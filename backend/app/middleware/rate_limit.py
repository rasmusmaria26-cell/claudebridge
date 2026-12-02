"""In-process sliding-window rate limiting.

State is per API process. With several replicas the effective limit is multiplied by the replica
count; put a shared limiter (reverse proxy or Redis) in front for strict global limits. This
protects each process, and in particular slows credential guessing, which is the main goal.
"""

import threading
import time
from collections import deque
from dataclasses import dataclass


@dataclass(frozen=True)
class Rule:
    name: str
    limit: int
    window_seconds: float = 60.0


class RateLimiter:
    def __init__(self, enabled: bool = True, max_keys: int = 50_000) -> None:
        self.enabled = enabled
        self.max_keys = max_keys
        self._hits: dict[tuple[str, str], deque[float]] = {}
        self._lock = threading.Lock()

    def reset(self) -> None:
        with self._lock:
            self._hits.clear()

    def check(self, rule: Rule, key: str, now: float | None = None) -> tuple[bool, float]:
        """Records a hit. Returns (allowed, retry_after_seconds)."""
        if not self.enabled:
            return True, 0.0
        now = time.monotonic() if now is None else now
        cutoff = now - rule.window_seconds
        bucket_key = (rule.name, key)
        with self._lock:
            hits = self._hits.get(bucket_key)
            if hits is None:
                if len(self._hits) >= self.max_keys:
                    self._evict(cutoff)
                hits = self._hits[bucket_key] = deque()
            while hits and hits[0] <= cutoff:
                hits.popleft()
            if len(hits) >= rule.limit:
                return False, max(0.0, hits[0] + rule.window_seconds - now)
            hits.append(now)
            return True, 0.0

    def _evict(self, cutoff: float) -> None:
        stale = [k for k, h in self._hits.items() if not h or h[-1] <= cutoff]
        for k in stale:
            del self._hits[k]
        if len(self._hits) >= self.max_keys:  # still full: drop the oldest half
            for k in sorted(self._hits, key=lambda k: self._hits[k][-1])[: self.max_keys // 2]:
                del self._hits[k]
