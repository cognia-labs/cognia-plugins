"""SQLite-backed persistence for :class:`repowiki.core.rag.SimpleRAG`.

The chat RAG used to rebuild itself from scratch every time the server
restarted -- O(n) tokenisation on every cold start, even when nothing in
the project had changed. This module persists the index so:

  - A repeat scan with ``--since`` only re-chunks the changed files.
  - A server restart can reload an existing index in milliseconds.
  - Wiki-page chunks live alongside code chunks under a ``kind`` flag so
    chat queries can target either.

The DB lives next to the analyzer cache in the plugin's host-injected data
directory. A separate file (rather than reusing the analyzer's ``cache.db``)
means wiping the chat index does not cost the wiki cache.
"""

from __future__ import annotations

import json
import logging
from array import array
from collections import Counter
from pathlib import Path

import aiosqlite

from repowiki.core.rag import Chunk, SimpleRAG
from repowiki.host import PATHS

# Rebuild older incompatible indexes on the next scan. Newer ones stay intact.
#
# v2: the IDF blob is JSON, not pickle. Unpickling is arbitrary code
# execution, and this row is written by a sandboxed plugin into a file on
# disk — exactly the shape where "it is only our own data" stops being true
# the moment anything else can write it.
#
# v3: chunk rows carry a `vector` BLOB (little-endian float32) and the meta
# row records the embedding width. Older rows are dropped, not reinterpreted
# — a rebuilt index re-embeds at scan time anyway.
SCHEMA_VERSION = 3

logger = logging.getLogger(__name__)


def _load_json_blob(blob, default):
    """Decode a stored JSON blob, tolerating a row written by an older build.

    A v1 row held a pickle here. It is never unpickled — the schema-version
    check drops those rows before we get this far — but a hand-edited or
    truncated blob must not take the whole index down either, so a decode
    failure degrades to the default and the caller rebuilds.
    """
    if isinstance(blob, (bytes, bytearray)):
        try:
            blob = blob.decode("utf-8")
        except UnicodeDecodeError:
            return default
    try:
        value = json.loads(blob)
    except (TypeError, ValueError):
        return default
    return value if isinstance(value, type(default)) else default


class RagStore:
    """async, project-scoped persistence layer for SimpleRAG."""

    def __init__(self, db_path: str | Path | None = None):
        self._explicit_path = str(db_path) if db_path else None
        self._db: aiosqlite.Connection | None = None

    @property
    def db_path(self) -> str:
        return self._explicit_path or str(PATHS.index_db)

    async def init(self) -> None:
        Path(self.db_path).parent.mkdir(parents=True, exist_ok=True)
        self._db = await aiosqlite.connect(self.db_path)
        await self._db.executescript(
            """
            CREATE TABLE IF NOT EXISTS rag_files (
                project_id TEXT NOT NULL,
                path       TEXT NOT NULL,
                sha        TEXT NOT NULL,
                kind       TEXT NOT NULL,
                PRIMARY KEY (project_id, kind, path)
            );
            CREATE TABLE IF NOT EXISTS rag_chunks (
                project_id TEXT    NOT NULL,
                chunk_id   INTEGER NOT NULL,
                path       TEXT    NOT NULL,
                line_start INTEGER NOT NULL,
                line_end   INTEGER NOT NULL,
                content    TEXT    NOT NULL,
                kind       TEXT    NOT NULL,
                length     INTEGER NOT NULL,
                tf_blob    BLOB    NOT NULL,
                vector     BLOB,
                PRIMARY KEY (project_id, chunk_id)
            );
            CREATE TABLE IF NOT EXISTS rag_meta (
                project_id     TEXT PRIMARY KEY,
                schema_version INTEGER NOT NULL,
                doc_count      INTEGER NOT NULL,
                avgdl          REAL    NOT NULL,
                k1             REAL    NOT NULL,
                b              REAL    NOT NULL,
                max_chunk_lines    INTEGER NOT NULL,
                soft_chunk_lines   INTEGER NOT NULL,
                overlap_lines      INTEGER NOT NULL,
                idf_blob       BLOB    NOT NULL,
                vector_dims    INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS rag_chunks_by_project
                ON rag_chunks (project_id, chunk_id);
            """
        )
        columns = await self._db.execute_fetchall("PRAGMA table_info(rag_files)")
        if [row[1] for row in columns if row[5]] == ["project_id", "path"]:
            # Old indexes already have kind. Extend their primary key without
            # invalidating the last committed project or its embeddings.
            await self._db.executescript(
                """
                BEGIN IMMEDIATE;
                CREATE TABLE scoped_rag_files (
                    project_id TEXT NOT NULL, path TEXT NOT NULL, sha TEXT NOT NULL,
                    kind TEXT NOT NULL, PRIMARY KEY (project_id, kind, path)
                );
                INSERT INTO scoped_rag_files (project_id, path, sha, kind)
                    SELECT project_id, path, sha, kind FROM rag_files;
                DROP TABLE rag_files;
                ALTER TABLE scoped_rag_files RENAME TO rag_files;
                COMMIT;
                """
            )
        await self._db.commit()

    async def close(self) -> None:
        if self._db:
            await self._db.close()
            self._db = None

    # ---------- file-level helpers (used by incremental scan) ----------

    async def list_indexed_files(self, project_id: str, kind: str = "code") -> dict[str, str]:
        """Return ``{path: sha}`` for the requested source kind.

        Callers diff this against the current project's content hashes to
        decide what to upsert and what to delete.
        """
        if not self._db:
            return {}
        cur = await self._db.execute(
            "SELECT path, sha FROM rag_files WHERE project_id = ? AND kind = ?",
            (project_id, kind),
        )
        rows = await cur.fetchall()
        return {row[0]: row[1] for row in rows}

    async def project_stats(self, project_id: str) -> dict | None:
        """Index size metadata without loading the index itself.

        The status tool asks "is there an index for this project" — answering
        that by deserialising 10k chunks would make the probe the heaviest
        call in the surface. ``None`` means no snapshot exists.
        """
        if not self._db:
            return None
        cur = await self._db.execute(
            "SELECT doc_count, vector_dims FROM rag_meta WHERE project_id = ?",
            (project_id,),
        )
        row = await cur.fetchone()
        if row is None:
            return None
        return {"docCount": int(row[0]), "vectorDims": int(row[1] or 0)}

    async def _delete_project_rows(self, project_id: str) -> None:
        """Drop every index row for a project without committing.

        The caller owns the transaction, so a crash cannot land between the
        delete and whatever replaces it.
        """
        assert self._db is not None
        for table in ("rag_files", "rag_chunks", "rag_meta"):
            await self._db.execute(
                f"DELETE FROM {table} WHERE project_id = ?", (project_id,)
            )

    async def delete_project(self, project_id: str) -> None:
        if not self._db:
            return
        await self._delete_project_rows(project_id)
        await self._db.commit()

    async def discard_generations(self, project_id: str, keep: str | None = None) -> None:
        """Remove obsolete generations, including pre-generation indexes."""
        assert self._db is not None
        prefix = project_id + ":"
        rows = await self._db.execute_fetchall(
            "SELECT project_id FROM rag_meta WHERE (project_id = ? OR substr(project_id, 1, ?) = ?) "
            "AND schema_version <= ?",
            (project_id, len(prefix), prefix, SCHEMA_VERSION),
        )
        for (key,) in rows:
            if key != keep:
                await self._delete_project_rows(key)
        await self._db.commit()

    # ---------- whole-RAG save / load ----------

    async def save(self, project_id: str, rag: SimpleRAG) -> None:
        """write the entire RAG snapshot for ``project_id`` atomically.

        We don't try to apply per-chunk diffs to the DB because the
        in-memory ``SimpleRAG`` already recomputes everything on
        ``rebuild_global``; persisting the result wholesale keeps the
        load path simple (one query per table) at the cost of a full
        re-write per save. With <50k chunks for a 5k-file repo this is
        still well under a second.
        """
        if not self._db:
            return

        # One transaction for the whole snapshot: a crash between dropping
        # the old rows and writing the new ones must leave the *old* index
        # intact, not an empty project. sqlite auto-opens the transaction on
        # the first DELETE and holds it until the final commit.
        try:
            await self._delete_project_rows(project_id)

            await self._db.executemany(
                "INSERT INTO rag_files (project_id, path, sha, kind) VALUES (?, ?, ?, ?)",
                [
                    (project_id, path, sha, kind)
                    for (kind, path), sha in rag._file_sha.items()
                ],
            )

            # Chunks + TF vectors (one row per chunk; tf serialized as JSON) and,
            # when the semantic pass ran, the embedding as a float32 blob.
            chunk_rows = []
            for idx, chunk in enumerate(rag.chunks):
                tf = rag._tf_vectors[idx]
                length = rag._chunk_lens[idx]
                vector = rag._vectors[idx] if idx < len(rag._vectors) else None
                chunk_rows.append(
                    (
                        project_id,
                        idx,
                        chunk.file_path,
                        chunk.line_start,
                        chunk.line_end,
                        chunk.content,
                        chunk.kind,
                        length,
                        json.dumps(dict(tf), ensure_ascii=False),
                        array("f", vector).tobytes() if vector else None,
                    )
                )
            if chunk_rows:
                await self._db.executemany(
                    "INSERT INTO rag_chunks "
                    "(project_id, chunk_id, path, line_start, line_end, content, kind, length, tf_blob, vector) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    chunk_rows,
                )

            # Meta row: global IDF + tuning knobs. JSON, not pickle: the saving
            # on a large vocabulary is real but it is not worth making a row on
            # disk into an arbitrary-code-execution vector.
            idf_blob = json.dumps(rag._idf, ensure_ascii=False)
            await self._db.execute(
                "INSERT INTO rag_meta "
                "(project_id, schema_version, doc_count, avgdl, k1, b, "
                " max_chunk_lines, soft_chunk_lines, overlap_lines, idf_blob, vector_dims) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    project_id,
                    SCHEMA_VERSION,
                    len(rag.chunks),
                    rag._avgdl,
                    rag._k1,
                    rag._b,
                    rag.max_chunk_lines,
                    rag.soft_chunk_lines,
                    rag.overlap_lines,
                    idf_blob,
                    rag.vector_dims,
                ),
            )
        except BaseException:
            await self._db.rollback()
            raise
        await self._db.commit()

    async def load(self, project_id: str) -> SimpleRAG | None:
        """rehydrate a previously-saved RAG.

        Returns ``None`` if there's nothing saved for ``project_id`` or
        the saved schema version is older than the current code -- in
        which case the caller should rebuild from scratch and call
        :meth:`save` again.
        """
        if not self._db:
            return None
        cur = await self._db.execute(
            "SELECT schema_version, avgdl, k1, b, max_chunk_lines, "
            "soft_chunk_lines, overlap_lines, idf_blob, vector_dims "
            "FROM rag_meta WHERE project_id = ?",
            (project_id,),
        )
        meta = await cur.fetchone()
        if not meta:
            return None

        (
            schema_version, avgdl, k1, b,
            max_chunk_lines, soft_chunk_lines, overlap_lines, idf_blob,
            vector_dims,
        ) = meta
        if schema_version > SCHEMA_VERSION:
            logger.warning("Skipping newer index schema for %s", project_id)
            return None
        if schema_version < SCHEMA_VERSION:
            await self.delete_project(project_id)
            return None

        rag = SimpleRAG(
            k1=k1, b=b,
            max_chunk_lines=max_chunk_lines,
            soft_chunk_lines=soft_chunk_lines,
            overlap_lines=overlap_lines,
        )
        rag._idf = _load_json_blob(idf_blob, {})
        rag._avgdl = float(avgdl)
        rag.vector_dims = int(vector_dims or 0)

        # Chunks come back in chunk_id order so the in-memory list stays
        # aligned with the TF vector list (same invariant the in-memory
        # SimpleRAG relies on).
        cur = await self._db.execute(
            "SELECT chunk_id, path, line_start, line_end, content, kind, length, tf_blob, vector "
            "FROM rag_chunks WHERE project_id = ? ORDER BY chunk_id",
            (project_id,),
        )
        chunks_rows = await cur.fetchall()
        file_chunks: dict[tuple[str, str], list[int]] = {}
        for idx, (_cid, path, line_start, line_end, content, kind, length, tf_blob, vector) in enumerate(chunks_rows):
            rag.chunks.append(
                Chunk(
                    file_path=path,
                    line_start=line_start,
                    line_end=line_end,
                    content=content,
                    kind=kind,
                )
            )
            tf = Counter(json.loads(tf_blob))
            rag._tf_vectors.append(tf)
            rag._chunk_lens.append(length)
            if vector:
                restored = array("f")
                restored.frombytes(bytes(vector))
                rag._vectors.append(list(restored))
            else:
                rag._vectors.append(None)
            file_chunks.setdefault((kind, path), []).append(idx)

        rag._file_to_chunks = file_chunks

        cur = await self._db.execute(
            "SELECT kind, path, sha FROM rag_files WHERE project_id = ?",
            (project_id,),
        )
        rag._file_sha = {(kind, path): sha for kind, path, sha in await cur.fetchall()}

        # Norms are derived from tf + idf, both of which we just restored —
        # recompute once here rather than letting every query pay per chunk.
        rag.recompute_norms()

        return rag
