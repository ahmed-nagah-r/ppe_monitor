from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import pytest

from detectors.base import Detection, PPEDetector
from detectors.manager import ModelRegistry


@dataclass
class FakeDetector(PPEDetector):
    name: str
    tracking_resets: int = 0

    def detect(
        self,
        frame: np.ndarray,
        confidence_threshold: float | None = None,
        camera_id: str = "default",
    ) -> list[Detection]:
        _ = frame, confidence_threshold, camera_id
        return []

    def warmup(self) -> None:
        return

    def reset_tracking(self) -> None:
        self.tracking_resets += 1


@pytest.mark.asyncio
async def test_load_activate_and_rollback(monkeypatch: pytest.MonkeyPatch):
    async def _noop_validate(self, _detector):
        return

    monkeypatch.setattr("detectors.manager.build_detector", lambda model_class, checkpoint: FakeDetector(f"{model_class}:{checkpoint}"))
    monkeypatch.setattr(ModelRegistry, "_validate_detector", _noop_validate)

    registry = ModelRegistry()
    await registry.load_model("v1", "heuristic", activate=True)
    await registry.load_model("v2", "heuristic", activate=False)
    state = await registry.health()
    assert state["active_version"] == "v1"

    await registry.activate("v2")
    state = await registry.health()
    assert state["active_version"] == "v2"

    await registry.rollback()
    state = await registry.health()
    assert state["active_version"] == "v1"


@pytest.mark.asyncio
async def test_activation_resets_tracker_state_of_new_model(monkeypatch: pytest.MonkeyPatch):
    async def _noop_validate(self, _detector):
        return

    monkeypatch.setattr("detectors.manager.build_detector", lambda model_class, checkpoint: FakeDetector(f"{model_class}:{checkpoint}"))
    monkeypatch.setattr(ModelRegistry, "_validate_detector", _noop_validate)

    registry = ModelRegistry()
    v1 = await registry.load_model("v1", "heuristic", activate=True)
    v2 = await registry.load_model("v2", "heuristic", activate=False)
    resets_before = v1.detector.tracking_resets

    await registry.activate("v2")
    assert v2.detector.tracking_resets == 1

    await registry.activate("v2")
    assert v2.detector.tracking_resets == 1, "re-activating the active model is a no-op"

    await registry.rollback()
    assert v1.detector.tracking_resets == resets_before + 1, "stale tracks dropped on switch back"


@pytest.mark.asyncio
async def test_each_model_gets_its_own_single_thread_executor(monkeypatch: pytest.MonkeyPatch):
    async def _noop_validate(self, _detector):
        return

    monkeypatch.setattr("detectors.manager.build_detector", lambda model_class, checkpoint: FakeDetector(f"{model_class}:{checkpoint}"))
    monkeypatch.setattr(ModelRegistry, "_validate_detector", _noop_validate)

    registry = ModelRegistry()
    v1 = await registry.load_model("v1", "heuristic", activate=True)
    v2 = await registry.load_model("v2", "heuristic", activate=False)

    assert v1.executor is not v2.executor
    assert v1.executor._max_workers == 1
    lease = await registry.acquire()
    assert lease.executor is v1.executor
    await lease.release()


@pytest.mark.asyncio
async def test_acquire_keeps_inflight_refs(monkeypatch: pytest.MonkeyPatch):
    async def _noop_validate(self, _detector):
        return

    monkeypatch.setattr("detectors.manager.build_detector", lambda model_class, checkpoint: FakeDetector(f"{model_class}:{checkpoint}"))
    monkeypatch.setattr(ModelRegistry, "_validate_detector", _noop_validate)

    registry = ModelRegistry()
    await registry.load_model("v1", "heuristic", activate=True)
    lease = await registry.acquire()
    models = await registry.list_models()
    assert next(m for m in models if m["version"] == "v1")["active_refs"] == 1
    await lease.release()
    models = await registry.list_models()
    assert next(m for m in models if m["version"] == "v1")["active_refs"] == 0


@pytest.mark.asyncio
async def test_replicas_pin_each_camera_to_one_detector(monkeypatch: pytest.MonkeyPatch):
    async def _noop_validate(self, _detector):
        return

    monkeypatch.setattr("detectors.manager.build_detector", lambda model_class, checkpoint: FakeDetector(f"{model_class}:{checkpoint}"))
    monkeypatch.setattr(ModelRegistry, "_validate_detector", _noop_validate)

    registry = ModelRegistry(replicas=2)
    v1 = await registry.load_model("v1", "heuristic", activate=True)
    assert len(v1.replicas) == 2
    assert v1.replicas[0].detector is v1.detector
    assert v1.replicas[0].executor is v1.executor
    assert v1.replicas[0].detector is not v1.replicas[1].detector
    assert v1.replicas[0].executor is not v1.replicas[1].executor
    assert all(r.executor._max_workers == 1 for r in v1.replicas)

    leases = [await registry.acquire(camera_id=cam) for cam in ("cam-1", "cam-2", "cam-1", "cam-3")]
    assert leases[0].detector is leases[2].detector, "a camera always lands on the same replica"
    assert leases[0].executor is leases[2].executor
    assert leases[0].detector is not leases[1].detector, "new cameras go to the least-loaded replica"
    assert leases[3].detector is leases[0].detector
    for lease in leases:
        await lease.release()

    state = await registry.health()
    assert state["replicas"] == {"v1": 2}


@pytest.mark.asyncio
async def test_activation_resets_every_replica_and_repins_cameras(monkeypatch: pytest.MonkeyPatch):
    async def _noop_validate(self, _detector):
        return

    monkeypatch.setattr("detectors.manager.build_detector", lambda model_class, checkpoint: FakeDetector(f"{model_class}:{checkpoint}"))
    monkeypatch.setattr(ModelRegistry, "_validate_detector", _noop_validate)

    registry = ModelRegistry(replicas=3)
    v1 = await registry.load_model("v1", "heuristic", activate=True)
    v2 = await registry.load_model("v2", "heuristic", activate=False)
    lease = await registry.acquire(camera_id="cam-1")
    await lease.release()
    assert v1.camera_replicas == {"cam-1": 0}
    resets_before = [r.detector.tracking_resets for r in v1.replicas]

    await registry.activate("v2")
    assert [r.detector.tracking_resets for r in v2.replicas] == [1, 1, 1]

    await registry.rollback()
    assert [r.detector.tracking_resets for r in v1.replicas] == [n + 1 for n in resets_before]
    assert v1.camera_replicas == {}, "stale camera pinning dropped with the trackers"


@pytest.mark.asyncio
async def test_unload_waits_for_leases_on_any_replica(monkeypatch: pytest.MonkeyPatch):
    async def _noop_validate(self, _detector):
        return

    monkeypatch.setattr("detectors.manager.build_detector", lambda model_class, checkpoint: FakeDetector(f"{model_class}:{checkpoint}"))
    monkeypatch.setattr(ModelRegistry, "_validate_detector", _noop_validate)

    registry = ModelRegistry(replicas=2)
    v1 = await registry.load_model("v1", "heuristic", activate=True)
    await registry.load_model("v2", "heuristic", activate=False)
    await registry.acquire(camera_id="cam-1")
    second = await registry.acquire(camera_id="cam-2")
    assert second.detector is v1.replicas[1].detector

    await registry.activate("v2")
    with pytest.raises(RuntimeError, match="in-flight"):
        await registry.unload("v1")

    await registry.release("v1")
    await second.release()
    await registry.unload("v1")
    assert all(r.executor._shutdown for r in v1.replicas)
    assert (await registry.health())["loaded_versions"] == ["v2"]


@pytest.mark.asyncio
async def test_replica_executor_applies_its_torch_thread_budget(monkeypatch: pytest.MonkeyPatch):
    torch = pytest.importorskip("torch")

    async def _noop_validate(self, _detector):
        return

    monkeypatch.setattr("detectors.manager.build_detector", lambda model_class, checkpoint: FakeDetector(f"{model_class}:{checkpoint}"))
    monkeypatch.setattr(ModelRegistry, "_validate_detector", _noop_validate)

    registry = ModelRegistry(replicas=2, torch_threads=3)
    v1 = await registry.load_model("v1", "heuristic", activate=True)
    budgets = [r.executor.submit(torch.get_num_threads).result() for r in v1.replicas]
    assert budgets == [3, 3]
    await registry.shutdown()
