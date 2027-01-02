"""Restart behaviour: a scanned wiki must outlive the session that made it.

Before the wiki store existed, a plugin-host restart emptied ``_SCANS`` — the
panel showed "no wiki yet" and every tool asked for a fresh scan. These drive
the full cycle: scan → persist → simulated restart → reads, search, ask and
staleness still work, and rescan re-acquires the *source* rather than a clone
path that stopped existing.
"""

from __future__ import annotations

import asyncio
import json

import main
import pytest
from repowiki.core.rag_store import RagStore
from repowiki.core.wiki_builder import Wiki, WikiPage
from repowiki.core.wiki_store import WikiStore
from repowiki.host import HostBridge, WorkspaceHandle, configure_paths, set_host
from repowiki.pipeline import ScanResult


def _write_repo(root):
    (root / "core").mkdir()
    (root / "core" / "engine.py").write_text(
        "from .store import save\n\ndef run():\n    return save()\n"
    )
    (root / "core" / "store.py").write_text("def save():\n    return 1\n")
    (root / "README.md").write_text("# Demo\n\nA demo project.\n")


class FakeA2ui:
    """The two calls `_push_panel` makes on a rescan action."""

    def __init__(self):
        self.updated: list[str] = []

    async def updateComponents(self, surface_id, components):
        self.updated.append(surface_id)

    async def setReady(self, surface_id):
        pass


class FakeCtx:
    def __init__(self):
        self.a2ui = FakeA2ui()


class FakeCognia:
    def __init__(self):
        self.ctx = FakeCtx()


class FakeHost(HostBridge):
    """One local checkout, a canned model, and a recordable diff."""

    def __init__(self, root, *, changed=None, head_ref="c0ffee"):
        self.root = str(root)
        self._changed = changed or []
        self._head_ref = head_ref
        self.specs: list[dict] = []
        self.prompts: list[str] = []

    async def agent_run(self, prompt, options):
        self.prompts.append(prompt)
        return {
            "text": json.dumps(
                {
                    "name": "demo",
                    "purpose": "a demo project",
                    "summary": "it demos",
                    "description": "it demos",
                    "modules": [],
                    "components": [],
                    "steps": [],
                    "entry_points": [],
                }
            ),
            "usage": {"inputTokens": 3, "outputTokens": 5},
        }

    async def workspace_acquire(self, spec):
        self.specs.append(spec)
        return {"root": self.root, "origin": "local-path", "headRef": self._head_ref}

    async def workspace_walk(self, handle, options):
        return {
            "entries": ["core/engine.py", "core/store.py", "README.md"],
            "truncated": False,
            "skippedSensitive": 0,
        }

    async def workspace_changed_since(self, handle, ref):
        return self._changed


def _result_clone(project_id: str) -> ScanResult:
    """A second scan entry without running the pipeline."""
    return ScanResult(
        project_id=project_id,
        wiki=Wiki(
            project_name="other",
            pages=[WikiPage(id="index", title="Overview", content="# x")],
        ),
        handle=WorkspaceHandle(root="/other", origin="local-path"),
        project=None,
        source="/other",
    )


@pytest.fixture(autouse=True)
def clean_state(tmp_path, monkeypatch):
    configure_paths(tmp_path / "plugin-data")
    monkeypatch.setattr(main, "get_config", dict)
    main._SCANS.clear()
    main._INDEXES.clear()
    main._FRESHNESS.clear()
    main._PANEL_STATE.clear()
    yield tmp_path
    main._SCANS.clear()
    main._INDEXES.clear()
    main._FRESHNESS.clear()
    main._PANEL_STATE.clear()
    set_host(None)
    configure_paths(None)


@pytest.fixture
def repo(tmp_path):
    root = tmp_path / "demo"
    root.mkdir()
    _write_repo(root)
    return root


async def _simulate_restart() -> None:
    """What the next plugin-host process does before serving a tool call."""
    main._SCANS.clear()
    main._INDEXES.clear()
    main._FRESHNESS.clear()
    await main._rehydrate_scans()


async def test_a_scanned_wiki_survives_a_restart(repo):
    host = FakeHost(repo)
    set_host(host)
    summary = await main.repowiki_scan(str(repo))
    project_id = summary["projectId"]

    await _simulate_restart()

    assert project_id in main._SCANS
    result = main._SCANS[project_id]
    assert result.project is None  # contents were not resurrected
    listed = main.repowiki_list()["projects"]
    assert [p["projectId"] for p in listed] == [project_id]
    assert listed[0]["live"] is False
    assert listed[0]["source"] == str(repo)


async def test_rehydrated_reads_search_and_ask_all_answer(repo):
    set_host(FakeHost(repo))
    summary = await main.repowiki_scan(str(repo))
    project_id = summary["projectId"]

    await _simulate_restart()

    page = main.repowiki_get_page(project_id, "index")
    assert page["title"] == "Overview"
    # The repo map came back from the snapshot, not a rebuilt graph.
    entries = main.repowiki_map(project_id)["entries"]
    assert entries[0]["path"] == "core/store.py"
    # Search answers from the index the scan persisted — no rescan needed.
    hits = await main.repowiki_search(project_id, "save")
    assert hits["citations"], "a restarted wiki that cannot be searched is dead"
    out = await main.repowiki_ask(project_id, "what does save return?")
    assert out["answer"]


async def test_a_single_project_makes_project_id_optional(repo):
    set_host(FakeHost(repo))
    await main.repowiki_scan(str(repo))

    out = await main.repowiki_ask("", "what does save return?")
    assert out["answer"]
    hits = await main.repowiki_search("", "save")
    assert hits["citations"]


async def test_an_omitted_project_id_between_several_fails_naming_them(repo):
    set_host(FakeHost(repo))
    await main.repowiki_scan(str(repo))
    other = _result_clone("otherwiki")
    main._SCANS["other"] = other

    with pytest.raises(ValueError, match="several wikis"):
        await main.repowiki_ask("", "anything")


async def test_rehydrated_staleness_still_asks_git(repo):
    set_host(FakeHost(repo, changed=["core/store.py"]))
    summary = await main.repowiki_scan(str(repo))
    project_id = summary["projectId"]

    await _simulate_restart()

    out = await main.repowiki_ask(project_id, "what does save return?")
    assert out["freshness"]["known"] is True
    assert out["freshness"]["stale"] is True


async def test_rescan_uses_the_source_so_a_dead_clone_path_is_never_walked(repo, monkeypatch):
    host = FakeHost(repo)
    set_host(host)
    fake_cognia = FakeCognia()
    monkeypatch.setattr(main, "cognia", fake_cognia)
    summary = await main.repowiki_scan(str(repo))
    project_id = summary["projectId"]

    await _simulate_restart()
    host.specs.clear()
    # Even if the recorded root no longer exists on disk, rescan re-acquires
    # the source — the pipeline resolves it through workspace.acquire again.
    result = main._SCANS[project_id]
    assert result.handle.paths == []
    result.handle.root = "/released/clone/that/is/gone"
    # The panel remembered which repo it was showing before the restart.
    main._PANEL_STATE["cognia-repowiki:session:s1"] = {
        "projectId": project_id,
        "pageId": "index",
    }

    await main.repowiki_panel_action(
        {
            "action": "repowiki:rescan",
            "surfaceId": "cognia-repowiki:session:s1",
            "data": {},
        }
    )
    # The action hook hands the scan to a background task and returns; wait
    # for that task the way the panel does — by its outcome.
    await main._RESCANS[project_id]

    assert host.specs[-1] == {"kind": "auto", "input": str(repo)}
    assert main._SCANS[project_id].project is not None


async def test_a_rescan_after_a_restart_keeps_the_scans_include_and_exclude_scope(
    repo, monkeypatch
):
    set_host(FakeHost(repo))
    monkeypatch.setattr(main, "cognia", FakeCognia())
    scope = {
        "includedDirs": ["core"],
        "includedFiles": ["*.toml"],
        "excludedDirs": ["generated"],
        "excludedFiles": ["store.py"],
    }
    summary = await main.repowiki_scan(str(repo), **scope)
    project_id = summary["projectId"]

    def scanned_paths() -> set[str]:
        return {entry["path"] for entry in main._SCANS[project_id].map_entries}

    assert scanned_paths() == {"core/engine.py"}

    await _simulate_restart()
    assert main._SCANS[project_id].scope == scope
    assert scanned_paths() == {"core/engine.py"}
    # A model rescanning through the tool is told which rules to pass again.
    assert main.repowiki_list()["projects"][0]["scope"] == scope

    main._PANEL_STATE["cognia-repowiki:session:s1"] = {"projectId": project_id, "pageId": "index"}
    await main.repowiki_panel_action(
        {"action": "repowiki:rescan", "surfaceId": "cognia-repowiki:session:s1", "data": {}}
    )
    await main._RESCANS[project_id]

    # README.md and core/store.py stayed outside the scope the user chose.
    assert main._SCANS[project_id].project is not None
    assert scanned_paths() == {"core/engine.py"}
    assert main._SCANS[project_id].scope == scope


async def test_delete_drops_the_snapshot_and_the_index(repo):
    set_host(FakeHost(repo))
    summary = await main.repowiki_scan(str(repo))
    project_id = summary["projectId"]

    out = await main.repowiki_delete(project_id)
    assert out == {"projectId": project_id, "deleted": True}

    await _simulate_restart()
    assert project_id not in main._SCANS
    with pytest.raises(ValueError, match="No wiki for"):
        main.repowiki_get_page(project_id, "index")


@pytest.mark.parametrize("failed", [RagStore, WikiStore])
async def test_a_failed_scan_commit_keeps_the_previous_pair(repo, monkeypatch, failed):
    host = FakeHost(repo, head_ref="v1")
    set_host(host)
    pid = (await main.repowiki_scan(str(repo)))["projectId"]

    async def refuse(*_args):
        raise OSError("write failed")

    async def source():
        result = await main.repowiki_file_chunks(pid, "core/store.py")
        return result["chunks"][0]["content"]

    (repo / "core/store.py").write_text("def save():\n    return 77\n")
    host._head_ref = "v2"
    with monkeypatch.context() as patch:
        patch.setattr(failed, "save", refuse)
        response = await main.repowiki_scan(str(repo))
    assert "return 77" in await source()
    assert any("memory" in warning.lower() for warning in response["warnings"])
    await _simulate_restart()
    assert main._SCANS[pid].handle.head_ref == "v1"
    assert "return 1" in await source()

    await main.repowiki_scan(str(repo))
    await _simulate_restart()
    assert main._SCANS[pid].handle.head_ref == "v2"
    assert "return 77" in await source()


async def test_real_wiki_directory_and_generated_namesake_survive_restart_and_config(repo, monkeypatch):
    (repo / "wiki").mkdir()
    (repo / "wiki" / "index.md").write_text("# Demo\nsourceOnlyToken")
    (repo / "wiki" / "alpha.py").write_text("def alpha(): return 1")

    class WithWiki(FakeHost):
        async def workspace_walk(self, handle, options):
            result = await super().workspace_walk(handle, options)
            result["entries"] += ["wiki/alpha.py", "wiki/index.md"]
            return result

    cfg = {"rag_index_wiki": True, "rag_semantic": False}
    monkeypatch.setattr(main, "get_config", lambda: dict(cfg))
    set_host(WithWiki(repo))
    pid = (await main.repowiki_scan(str(repo)))["projectId"]
    for enabled in (True, False, True):
        cfg["rag_index_wiki"] = enabled
        main.on_config_updated(cfg)
        for restart in (False, True):
            if restart:
                await _simulate_restart()
            result = await main.repowiki_file_chunks(pid, "wiki/alpha.py")
            assert "alpha" in result["chunks"][0]["content"]
            page = await main.repowiki_file_chunks(pid, "wiki/index.md")
            assert all(chunk["kind"] == "code" for chunk in page["chunks"])
            assert "sourceOnlyToken" in page["chunks"][0]["content"]
            wiki = (await main.repowiki_search(pid, "demo", scope="wiki"))["citations"]
            assert bool(wiki) == enabled
            assert all(item["kind"] == "wiki" for item in wiki)


async def test_source_switch_survives_restart_and_reenable(repo, monkeypatch):
    set_host(FakeHost(repo))
    cfg = {"rag_index_wiki": True, "rag_semantic": False}
    monkeypatch.setattr(main, "get_config", lambda: dict(cfg))
    pid = (await main.repowiki_scan(str(repo)))["projectId"]
    for enabled in (True, False, True):
        cfg["rag_index_wiki"] = enabled
        main.on_config_updated(cfg)
        for restart in (False, True):
            if restart:
                await _simulate_restart()
            assert bool((await main.repowiki_search(pid,"demo",scope="wiki"))["citations"]) == enabled
            assert (await main.repowiki_file_chunks(pid,"core/store.py"))["chunks"]


async def test_delete_during_a_tool_scan_cannot_resurrect_the_wiki(repo, monkeypatch):
    set_host(FakeHost(repo))
    pid = (await main.repowiki_scan(str(repo)))["projectId"]
    entered, resume = asyncio.Event(), asyncio.Event()
    save = WikiStore.save

    async def parked(self, result):
        entered.set()
        await resume.wait()
        await save(self, result)

    monkeypatch.setattr(WikiStore, "save", parked)
    running = asyncio.create_task(main.repowiki_scan(str(repo)))
    await asyncio.wait_for(entered.wait(), 5)
    deleting = asyncio.create_task(main.repowiki_delete(pid))
    await asyncio.wait({deleting}, timeout=0.1)
    resume.set()
    assert (await deleting)["deleted"] is True
    await asyncio.gather(running, return_exceptions=True)
    assert pid not in main._INDEXES
    assert pid not in main._SCANS
    await _simulate_restart()
    assert pid not in main._SCANS


async def test_retired_generations_are_collected_after_success_and_delete(repo):
    set_host(FakeHost(repo))
    pid = (await main.repowiki_scan(str(repo)))["projectId"]
    prior_key = main._SCANS[pid].index_key
    await main.repowiki_scan(str(repo))
    key = main._SCANS[pid].index_key
    assert key != prior_key
    store = RagStore()
    await store.init()
    try:
        assert await store.project_stats(prior_key) is None
        assert await store.project_stats(key)
        await main.repowiki_delete(pid)
        assert await store.project_stats(key) is None
    finally:
        await store.close()


@pytest.mark.parametrize("during", ["scan", "search"])
async def test_ignore_stale_index_build_on_config_change(repo, monkeypatch, during):
    set_host(FakeHost(repo))
    cfg = {"rag_index_wiki": True, "rag_semantic": False}
    monkeypatch.setattr(main, "get_config", lambda: dict(cfg))
    if during == "search":
        pid = (await main.repowiki_scan(str(repo)))["projectId"]
        await _simulate_restart()
    build = main.build_index
    started, resume = asyncio.Event(), asyncio.Event()

    async def paused(*args, **kwargs):
        started.set()
        await resume.wait()
        return await build(*args, **kwargs)

    monkeypatch.setattr(main, "build_index", paused)
    job = asyncio.create_task(
        main.repowiki_scan(str(repo)) if during == "scan"
        else main.repowiki_search(pid, "demo", scope="wiki")
    )
    await asyncio.wait_for(started.wait(), 5)
    cfg["rag_index_wiki"] = False
    main.on_config_updated(cfg)
    resume.set()
    result = await job
    if during == "scan":
        pid = result["projectId"]
    else:
        assert not result["citations"]
    for restart in (False, True):
        if restart:
            await _simulate_restart()
        assert not (await main.repowiki_search(pid, "demo", scope="wiki"))["citations"]
        assert (await main.repowiki_file_chunks(pid, "core/store.py"))["chunks"]

class ReusingCheckout(FakeHost):
    def __init__(self, repo, *, with_id=False):
        super().__init__(repo)
        self.with_id = with_id
        self.releases = []
        self.error = None

    async def workspace_acquire(self, spec):
        raw = await super().workspace_acquire(spec)
        if self.with_id:
            raw["id"] = f"lease-{len(self.specs)}"
        return {**raw, "origin": "clone", "ephemeral": True}

    async def workspace_walk(self, handle, options):
        if self.error:
            raise self.error
        return await super().workspace_walk(handle, options)

    async def workspace_release(self, handle):
        self.releases.append(handle)
        return True


@pytest.mark.parametrize("failure", [OSError, asyncio.CancelledError])
async def test_second_walk_failure_leaves_a_legacy_shared_checkout_live(repo, failure):
    host = set_host(ReusingCheckout(repo))
    project_id = (await main.repowiki_scan(str(repo)))["projectId"]
    previous = main._SCANS[project_id]
    host.error = failure("interrupted walk")
    with pytest.raises(failure, match="interrupted walk"):
        await main.repowiki_scan(str(repo))
    assert main._SCANS[project_id] is previous
    assert host.releases == []
    await main.repowiki_delete(project_id)
    await main.on_shutdown()
    assert [entry["root"] for entry in host.releases] == [str(repo)]


@pytest.mark.parametrize("with_id", [False, True])
async def test_scan_replacement_and_shutdown_surrender_each_checkout_once(repo, with_id):
    host = set_host(ReusingCheckout(repo, with_id=with_id))
    project_id = (await main.repowiki_scan(str(repo)))["projectId"]
    await main.repowiki_scan(str(repo))
    assert [entry.get("id") for entry in host.releases] == (["lease-1"] if with_id else [])
    await main.on_shutdown()
    await main.on_shutdown()
    assert [entry.get("id") for entry in host.releases] == (
        ["lease-1", "lease-2"] if with_id else [None]
    )
    await main._rehydrate_scans()
    assert main._SCANS[project_id].project is None
    await main.repowiki_delete(project_id)
    assert len(host.releases) == (2 if with_id else 1)


async def test_deleted_project_does_not_share_release_with_another_live_scan(repo):
    host = set_host(ReusingCheckout(repo))
    left = (await main.repowiki_scan(str(repo)))["projectId"]
    right = (await main.repowiki_scan(str(repo / "alias")))["projectId"]
    assert left != right
    await main.repowiki_delete(left)
    assert host.releases == []
    await main.on_shutdown()
    assert [entry["root"] for entry in host.releases] == [str(repo)]


async def test_a_new_checkout_at_a_different_path_retires_the_previous_one(repo, tmp_path):
    host = set_host(ReusingCheckout(repo))
    project_id = (await main.repowiki_scan(str(repo)))["projectId"]
    new = tmp_path / "new"
    new.mkdir()
    _write_repo(new)
    host.root = str(new)
    await main.repowiki_scan(str(repo))
    assert [entry["root"] for entry in host.releases] == [str(repo)]
    await main.repowiki_delete(project_id)
    assert [entry["root"] for entry in host.releases] == [str(repo), str(new)]

async def test_delete_waits_for_the_pending_git_read_and_drops_its_stale_result(repo):
    entered, resume = asyncio.Event(), asyncio.Event()

    class PausingGit(ReusingCheckout):
        async def workspace_changed_since(self, handle, ref):
            entered.set()
            await resume.wait()
            return ["old.py"]

    host = set_host(PausingGit(repo, with_id=True))
    pid = (await main.repowiki_scan(str(repo)))["projectId"]
    refreshing = asyncio.create_task(main._refresh_freshness(pid))
    await asyncio.wait_for(entered.wait(), timeout=5)
    removing = asyncio.create_task(main.repowiki_delete(pid))
    try:
        await asyncio.wait({removing}, timeout=0.05)
        assert host.releases == []
    finally:
        resume.set()
        await asyncio.gather(refreshing, removing)
    assert len(host.releases) == 1
    assert pid not in main._FRESHNESS

@pytest.mark.parametrize("with_id", [False, True])
async def test_shutdown_drains_a_cancelled_scan_with_a_late_checkout(repo, with_id):
    started = asyncio.Event()
    reply = asyncio.Event()

    class LateCheckout(ReusingCheckout):
        async def workspace_acquire(self, spec):
            started.set()
            await reply.wait()
            return await super().workspace_acquire(spec)

        async def workspace_walk(self, handle, options):
            pytest.fail("a cancelled checkout must not be enumerated")

    host = set_host(LateCheckout(repo, with_id=with_id))
    writer = asyncio.create_task(main.repowiki_scan(str(repo)))
    await asyncio.wait_for(started.wait(), 5)
    writer.cancel()
    await asyncio.sleep(0)
    shutdown = asyncio.create_task(main.on_shutdown())
    await asyncio.sleep(0)
    await asyncio.sleep(0)
    reply.set()
    await asyncio.wait_for(shutdown, 5)
    assert writer.cancelled()
    assert [lease.get("id") for lease in host.releases] == (["lease-1"] if with_id else [None])
    assert not host.checkouts.pending
    assert not host.checkouts.by_root
    assert not main._SCANS
