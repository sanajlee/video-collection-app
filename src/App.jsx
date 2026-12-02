import { useMemo, useState } from "react";

import HomePage from "./pages/HomePage";
import TaskPage from "./pages/TaskPage";
import CompletePage from "./pages/CompletePage";

function App() {
  const participantId = useMemo(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get("participant");
  }, []);

  const [screen, setScreen] = useState("home");
  const [isPreparing, setIsPreparing] = useState(false);
  const [prepareError, setPrepareError] = useState("");

  async function handleStart() {
    if (isPreparing) return;
    setIsPreparing(true);
    setPrepareError("");

    // 첫 영상 POST 전에 Render와 relay 연결을 준비한다.
    // Render 무료 인스턴스가 잠자고 있을 수 있으므로 여유 있게 기다린다.
    const base = (import.meta.env.VITE_API_BASE_URL || "").replace(/\/$/, "");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 110_000);

    try {
      const response = await fetch(`${base}/ready`, {
        method: "GET",
        signal: controller.signal,
        cache: "no-store",
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const ready = await response.json();
      if (!ready.ready) throw new Error("Relay not ready");
      setScreen("task");
    } catch (error) {
      console.error("Server readiness failed:", error);
      setPrepareError("서버 연결을 확인하지 못했습니다. 교내 중계 Mac과 터널이 켜져 있는지 확인한 뒤 다시 시도해 주세요.");
    } finally {
      clearTimeout(timer);
      setIsPreparing(false);
    }
  }

  // participant parameter가 없으면 실험을 시작하지 않게 함
  if (!participantId) {
    return (
      <main style={{ padding: "2rem" }}>
        <h1>잘못된 접근입니다.</h1>
        <p>참가자 코드가 포함된 실험 링크로 접속해주세요.</p>
      </main>
    );
  }

  if (screen === "home") {
    return (
      <HomePage
        participantId={participantId}
        onStart={handleStart}
        isPreparing={isPreparing}
        prepareError={prepareError}
      />
    );
  }

  if (screen === "task") {
    return (
      <TaskPage
        participantId={participantId}
        onComplete={() => setScreen("complete")}
        onBack={() => setScreen("home")}
      />
    );
  }

  if (screen === "complete") {
    return (
      <CompletePage participantId={participantId} />
    );
  }

  return null;
}

export default App;