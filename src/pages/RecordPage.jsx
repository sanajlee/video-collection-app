import faceShoulderGuide from "../assets/guides/face-shoulder-guide.PNG";
import { useEffect, useRef, useState } from "react";



function getSupportedMimeType() {
  const candidates = [
    "video/webm;codecs=vp9,opus",
    "video/webm;codecs=vp8,opus",
    "video/mp4;codecs=avc1,mp4a.40.2",
    "video/webm",
    "video/mp4",
  ];

  return (
    candidates.find((type) =>
      MediaRecorder.isTypeSupported(type)
    ) || ""
  );
}

const RECORD_FPS = 30;
const MAX_OUTPUT_WIDTH = 1280;
const MIN_ONSET_MS = 300;
const SPEECH_MARGIN_DB = 10; // Conservative pilot onset cue, not a QC pass/fail threshold.
const ONSET_ARM_DELAY_MS = 700; // Ignore transient input changes after recorder startup.
const BASELINE_MIN_MS = 1000; // Require a meaningful pre-recording reference.
const BASELINE_WINDOW_MS = 6000;
const LEVEL_UPDATE_MS = 90;

// An energy-based onset detector is a lightweight guide, not a clinical VAD.
function toDb(rms) {
  return 20 * Math.log10(Math.max(rms, 0.000001));
}

export default function RecordPage({
  onBack,
  participantId,
  task,
  item,
  onComplete,
}) {
  const videoRef = useRef(null);
  const previewRef = useRef(null);
  const recorderRef = useRef(null);
  const streamRef = useRef(null);
  const chunksRef = useRef([]);
  const recordedUrlRef = useRef(null);
  const recordCanvasRef = useRef(null);
  const captureAreaRef = useRef(null);
  const cropAnimationRef = useRef(null);
  const canvasStreamRef = useRef(null);
  const audioContextRef = useRef(null);
  const audioSourceRef = useRef(null);
  const audioAnalyserRef = useRef(null);
  const audioAnimationRef = useRef(null);
  const audioSamplesRef = useRef(null);
  const audioMonitorRef = useRef({ noiseDb: null, onsetCandidate: null, onsetAt: null, lastUpdate: 0, quietHistory: [], frozenNoiseDb: null, baselineReady: false });
  const recordingActiveRef = useRef(false);
  const recordingStartRef = useRef(null);
  const speechOnsetRef = useRef(null);

  const [isCameraReady, setIsCameraReady] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [recordedUrl, setRecordedUrl] = useState(null);

  const [recordedBlob, setRecordedBlob] = useState(null);
  const [recordingMetadata, setRecordingMetadata] = useState(null);
  const [mimeType, setMimeType] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [uploadElapsed, setUploadElapsed] = useState(0);
  const uploadStartRef = useRef(null);
  const [audioMeter, setAudioMeter] = useState({ levelDb: -60, noiseDb: -60, peakDb: -60, ready: false });
  const [speechElapsed, setSpeechElapsed] = useState(0);
  const [speechStarted, setSpeechStarted] = useState(false);
  // Task-specific timer. No timer for picture and monologue.
  const timerConfig = task.timer ?? null;
  const targetMs = timerConfig?.targetMs ?? 0;
  const timerMode = timerConfig?.mode ?? null;
  const minMs = timerConfig?.minMs ?? null;

  useEffect(() => {
    return () => {
      stopAudioMonitor();
      if (cropAnimationRef.current) {
        cancelAnimationFrame(cropAnimationRef.current);
        cropAnimationRef.current = null;
      }

      if (canvasStreamRef.current) {
        canvasStreamRef.current
          .getVideoTracks()
          .forEach((track) => track.stop());
        canvasStreamRef.current = null;
      }

      if (streamRef.current) {
        streamRef.current
          .getTracks()
          .forEach((track) => track.stop());

        streamRef.current = null;
      }

      if (recordedUrlRef.current) {
        URL.revokeObjectURL(recordedUrlRef.current);
        recordedUrlRef.current = null;
      }
    };
  }, []);

  // 장시간 전송 시 참가자가 멈춘 것으로 오해하지 않도록 경과 시간을 표시한다.
  // 요청을 임의로 중단하지는 않는다(이미 NAS에 저장됐을 수도 있기 때문).
  useEffect(() => {
    if (!isSubmitting) return;
    const tick = () => setUploadElapsed(
      Math.floor((Date.now() - uploadStartRef.current) / 1000)
    );
    tick();
    const interval = setInterval(tick, 1000);
    return () => clearInterval(interval);
  }, [isSubmitting]);

  // 녹화 시간 bar는 오디오 모니터의 최초 task closure와 독립적으로 갱신한다.
  // RecordPage가 item 사이에서 재마운트되지 않아도 최신 task.timer를 사용한다.
  useEffect(() => {
    if (!isRecording || targetMs <= 0) return;

    const tick = () => {
      const start = timerMode === "recording"
        ? recordingStartRef.current
        : speechOnsetRef.current;
      if (start === null) {
        setSpeechElapsed(0);
        return;
      }
      setSpeechElapsed(Math.min(targetMs, Math.max(0, performance.now() - start)));
    };

    tick();
    const interval = setInterval(tick, 100);
    return () => clearInterval(interval);
  }, [isRecording, targetMs, timerMode, item.id]);

  // 다음 item으로 넘어갈 때 녹화 결과만 초기화하고 카메라 스트림은 유지한다.
  useEffect(() => {
    stopCropDrawing();

    if (recordedUrlRef.current) {
      URL.revokeObjectURL(recordedUrlRef.current);
      recordedUrlRef.current = null;
    }

    setRecordedUrl(null);
    setRecordedBlob(null);
    setIsRecording(false);
    recordingActiveRef.current = false;
    audioMonitorRef.current.frozenNoiseDb = null;
    speechOnsetRef.current = null;
    setSpeechElapsed(0);
    setSpeechStarted(false);
    setIsSubmitting(false);
    setUploadElapsed(0);
    chunksRef.current = [];

    setRecordingMetadata((prev) =>
      prev
        ? {
            ...prev,
            createdAt: new Date().toISOString(),
            finishedAt: null,
            fileSizeBytes: null,
          }
        : prev
    );

    if (previewRef.current) {
      previewRef.current.pause();
      previewRef.current.removeAttribute("src");
      previewRef.current.load();
    }

    if (videoRef.current && streamRef.current) {
      videoRef.current.srcObject = streamRef.current;
    }
  }, [item.id]);

  async function startCamera() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: "user",
          width: { ideal: 1920 },
          height: { ideal: 1080 },
          frameRate: { ideal: 30 },
        },
        audio: {
          channelCount: 1,
          sampleRate: { ideal: 48000 },
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });

      stopAudioMonitor();
      if (streamRef.current) streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = stream;

      if (videoRef.current) {
        videoRef.current.srcObject = stream;
      }

      const videoSettings =
        stream.getVideoTracks()[0]?.getSettings();

      const audioSettings =
        stream.getAudioTracks()[0]?.getSettings();

      const selectedMimeType = getSupportedMimeType();

      setMimeType(selectedMimeType);

      setRecordingMetadata({
        createdAt: new Date().toISOString(),

        video: {
          width: videoSettings?.width,
          height: videoSettings?.height,
          frameRate: videoSettings?.frameRate,
          aspectRatio: videoSettings?.aspectRatio,
          facingMode: videoSettings?.facingMode,
        },

        audio: {
          sampleRate: audioSettings?.sampleRate,
          channelCount: audioSettings?.channelCount,
          echoCancellation: audioSettings?.echoCancellation,
          noiseSuppression: audioSettings?.noiseSuppression,
          autoGainControl: audioSettings?.autoGainControl,
        },

        mimeType: selectedMimeType,
      });

      setIsCameraReady(true);
      startAudioMonitor(stream);
    } catch (error) {
      console.error("Camera initialization failed:", error);
      setIsCameraReady(false);
    }
  }



  function stopAudioMonitor() {
    if (audioAnimationRef.current) cancelAnimationFrame(audioAnimationRef.current);
    audioAnimationRef.current = null;
    audioSourceRef.current?.disconnect();
    audioSourceRef.current = null;
    audioAnalyserRef.current = null;
    audioSamplesRef.current = null;
    if (audioContextRef.current) {
      // Don't await during unmount; close releases the microphone analysis graph.
      audioContextRef.current.close().catch(() => {});
      audioContextRef.current = null;
    }
  }

  function startAudioMonitor(stream) {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass || !stream.getAudioTracks().length) return;
    try {
      const context = new AudioContextClass();
      const source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 2048;
      analyser.smoothingTimeConstant = 0.3;
      source.connect(analyser); // Never connect to speakers (feedback).
      audioContextRef.current = context;
      audioSourceRef.current = source;
      audioAnalyserRef.current = analyser;
      audioSamplesRef.current = new Float32Array(analyser.fftSize);
      audioMonitorRef.current = { noiseDb: null, onsetCandidate: null, onsetAt: null, lastUpdate: 0, quietHistory: [], frozenNoiseDb: null, baselineReady: false };
      setAudioMeter({ levelDb: -60, noiseDb: -60, peakDb: -60, ready: false });

      function measure(now) {
        const analyserNode = audioAnalyserRef.current;
        if (!analyserNode) return;
        const samples = audioSamplesRef.current;
        analyserNode.getFloatTimeDomainData(samples);
        let energy = 0;
        let peak = 0;
        for (let i = 0; i < samples.length; i++) {
          const v = samples[i];
          energy += v * v;
          peak = Math.max(peak, Math.abs(v));
        }
        const db = toDb(Math.sqrt(energy / samples.length));
        const peakDb = toDb(peak);
        const state = audioMonitorRef.current;

        // Learn a quiet baseline from recent *pre-recording* input only.
        // Using a lower percentile avoids treating loud setup speech as room noise.
        // Freeze at recording start, so the noise line cannot chase a patient's voice.
        if (!recordingActiveRef.current) {
          state.quietHistory.push([now, db]);
          if (state.quietHistory.length > 360) state.quietHistory.shift();
          while (state.quietHistory.length && now - state.quietHistory[0][0] > BASELINE_WINDOW_MS) {
            state.quietHistory.shift();
          }
          // Use a recent *median*, not the lowest 20% of a 6s window.
          // An exceptionally quiet sample can make a +3dB threshold fire on silence.
          const recent = state.quietHistory.filter((entry) => now - entry[0] <= 2000);
          const sorted = recent.map((entry) => entry[1]).sort((a, b) => a - b);
          state.noiseDb = sorted.length ? sorted[Math.floor(sorted.length / 2)] : db;
          state.baselineReady = recent.length >= 10 && (recent.at(-1)[0] - recent[0][0]) >= BASELINE_MIN_MS;
        }
        const baseline = state.frozenNoiseDb ?? state.noiseDb ?? db;
        const triggerDb = baseline + SPEECH_MARGIN_DB;
        const isArmed = recordingActiveRef.current
          && recordingStartRef.current !== null
          && now - recordingStartRef.current >= ONSET_ARM_DELAY_MS
          && state.baselineReady && state.frozenNoiseDb !== null;
        if (recordingActiveRef.current && state.onsetAt === null) {
          if (isArmed && db >= triggerDb) {
            if (state.onsetCandidate === null) state.onsetCandidate = now;
            if (now - state.onsetCandidate >= MIN_ONSET_MS) {
              state.onsetAt = state.onsetCandidate;
              speechOnsetRef.current = state.onsetAt;
              setSpeechStarted(true);
            }
          } else {
            state.onsetCandidate = null;
          }
        }
        if (now - state.lastUpdate >= LEVEL_UPDATE_MS) {
          state.lastUpdate = now;
          setAudioMeter({ levelDb: db, noiseDb: baseline, peakDb, ready: true });
        }
        audioAnimationRef.current = requestAnimationFrame(measure);
      }
      audioAnimationRef.current = requestAnimationFrame(measure);
      context.resume().catch(() => {});
    } catch (error) {
      console.warn("Audio meter could not start:", error);
      stopAudioMonitor();
    }
  }

  function stopCropDrawing() {
    if (cropAnimationRef.current) {
      cancelAnimationFrame(cropAnimationRef.current);
      cropAnimationRef.current = null;
    }

    if (canvasStreamRef.current) {
      canvasStreamRef.current
        .getVideoTracks()
        .forEach((track) => track.stop());
      canvasStreamRef.current = null;
    }
  }

  function startRecording() {
    if (!streamRef.current || !videoRef.current) {
      alert("카메라가 준비되지 않았습니다.");
      return;
    }

    const video = videoRef.current;
    const canvas = recordCanvasRef.current;

    if (!canvas || typeof canvas.captureStream !== "function") {
      alert("이 브라우저에서는 부분 화면 녹화를 지원하지 않습니다.");
      return;
    }

    const sourceWidth = video.videoWidth;
    const sourceHeight = video.videoHeight;

    if (!sourceWidth || !sourceHeight) {
      alert("카메라 영상이 아직 준비 중입니다. 잠시 후 다시 시도해 주세요.");
      return;
    }

    chunksRef.current = [];

    if (recordedUrlRef.current) {
      URL.revokeObjectURL(recordedUrlRef.current);
      recordedUrlRef.current = null;
    }

    setRecordedUrl(null);
    setRecordedBlob(null);

    const captureArea = captureAreaRef.current;

    if (!captureArea) {
      alert("촬영 영역을 확인하지 못했습니다.");
      return;
    }

    // 화면에 실제 보이는 video-wrapper의 종횡비를 기준으로
    // 원본 카메라 프레임에서 동일한 영역을 계산한다.
    // preview는 object-fit: cover / object-position: center를 사용한다.
    const captureRect = captureArea.getBoundingClientRect();

    if (!captureRect.width || !captureRect.height) {
      alert("촬영 영역의 크기를 확인하지 못했습니다.");
      return;
    }

    const frameAspect =
      captureRect.width / captureRect.height;
    const sourceAspect =
      sourceWidth / sourceHeight;

    let sourceX = 0;
    let sourceY = 0;
    let cropWidth = sourceWidth;
    let cropHeight = sourceHeight;

    if (sourceAspect > frameAspect) {
      // 원본이 화면보다 더 넓음 → 좌우를 잘라낸다.
      cropWidth = sourceHeight * frameAspect;
      sourceX = (sourceWidth - cropWidth) / 2;
    } else if (sourceAspect < frameAspect) {
      // 원본이 화면보다 더 높음 → 위아래를 잘라낸다.
      cropHeight = sourceWidth / frameAspect;
      sourceY = (sourceHeight - cropHeight) / 2;
    }

    // 인코더 호환성을 위해 좌표와 출력 크기를 짝수로 맞춘다.
    sourceX = Math.max(
      0,
      Math.floor(sourceX / 2) * 2
    );
    sourceY = Math.max(
      0,
      Math.floor(sourceY / 2) * 2
    );
    cropWidth = Math.min(
      sourceWidth - sourceX,
      Math.floor(cropWidth / 2) * 2
    );
    cropHeight = Math.min(
      sourceHeight - sourceY,
      Math.floor(cropHeight / 2) * 2
    );

    // 전송량을 줄이기 위해 저장용 canvas는 최대 1280px 폭으로 제한한다.
    // crop 비율은 그대로 유지하고, 원본보다 작은 경우에는 업스케일하지 않는다.
    const outputScale = Math.min(
      1,
      MAX_OUTPUT_WIDTH / cropWidth
    );

    const outputWidth = Math.max(
      2,
      Math.floor((cropWidth * outputScale) / 2) * 2
    );
    const outputHeight = Math.max(
      2,
      Math.floor((cropHeight * outputScale) / 2) * 2
    );

    canvas.width = outputWidth;
    canvas.height = outputHeight;

    const ctx = canvas.getContext("2d", {
      alpha: false,
      desynchronized: true,
    });

    if (!ctx) {
      alert("녹화 화면을 준비하지 못했습니다.");
      return;
    }

    function drawCroppedFrame() {
      ctx.drawImage(
        video,
        sourceX,
        sourceY,
        cropWidth,
        cropHeight,
        0,
        0,
        outputWidth,
        outputHeight
      );

      cropAnimationRef.current = requestAnimationFrame(
        drawCroppedFrame
      );
    }

    drawCroppedFrame();

    const canvasStream = canvas.captureStream(RECORD_FPS);
    canvasStreamRef.current = canvasStream;

    const canvasVideoTrack = canvasStream.getVideoTracks()[0];
    const audioTracks = streamRef.current.getAudioTracks();

    const recordingStream = new MediaStream([
      canvasVideoTrack,
      ...audioTracks,
    ]);

    const options = {
      videoBitsPerSecond: 3_000_000,
      audioBitsPerSecond: 128_000,
    };

    if (mimeType) {
      options.mimeType = mimeType;
    }

    let recorder;

    try {
      recorder = new MediaRecorder(
        recordingStream,
        options
      );
    } catch (error) {
      stopCropDrawing();
      console.error("MediaRecorder initialization failed:", error);
      alert("녹화를 시작하지 못했습니다.");
      return;
    }

    recorderRef.current = recorder;

    setRecordingMetadata((prev) => ({
      ...(prev || {}),
      createdAt: new Date().toISOString(),
      crop: {
        mode: "visible-frame",
        objectFit: "cover",
        objectPosition: "center",
        sourceWidth,
        sourceHeight,
        sourceX,
        sourceY,
        cropWidth,
        cropHeight,
        outputWidth,
        outputHeight,
        outputScale,
        displayAspectRatio: frameAspect,
      },
    }));

    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) {
        chunksRef.current.push(event.data);
      }
    };

    recorder.onstop = () => {
      stopCropDrawing();

      const actualMimeType =
        recorder.mimeType ||
        mimeType ||
        "video/webm";

      const blob = new Blob(chunksRef.current, {
        type: actualMimeType,
      });

      if (recordedUrlRef.current) {
        URL.revokeObjectURL(recordedUrlRef.current);
      }

      const url = URL.createObjectURL(blob);

      recordedUrlRef.current = url;

      setRecordedBlob(blob);
      setRecordedUrl(url);

      setRecordingMetadata((prev) => ({
        ...prev,
        finishedAt: new Date().toISOString(),
        mimeType: actualMimeType,
        fileSizeBytes: blob.size,
      }));
    };

    recorder.onerror = (event) => {
      console.error("Recording failed:", event.error || event);
      stopCropDrawing();
      recordingActiveRef.current = false;
      setIsRecording(false);
      alert("녹화 중 오류가 발생했습니다.");
    };

    try {
      audioContextRef.current?.resume().catch(() => {});
      recorder.start(1000);
    } catch (error) {
      stopCropDrawing();
      alert("녹화를 시작하지 못했습니다.");
      return;
    }
    recordingStartRef.current = performance.now();
    speechOnsetRef.current = null;
    audioMonitorRef.current.onsetCandidate = null;
    audioMonitorRef.current.onsetAt = null;
    // Freeze the pre-recording quiet reference for this take.
    audioMonitorRef.current.frozenNoiseDb = audioMonitorRef.current.baselineReady
      ? audioMonitorRef.current.noiseDb : null;
    recordingActiveRef.current = true;
    setSpeechStarted(timerMode === "recording");
    setSpeechElapsed(0);
    setIsRecording(true);
  }

  function getFileExtension(type) {
    if (type?.includes("mp4")) return "mp4";
    return "webm";
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");

    anchor.href = url;
    anchor.download = filename;

    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();

    // click 직후 revoke하면 모바일에서 실패할 수 있어서 약간 늦춤
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 1000);
  }

  function retake() {
    if (recordedUrlRef.current) {
      URL.revokeObjectURL(recordedUrlRef.current);
      recordedUrlRef.current = null;
    }

    setRecordedUrl(null);
    setRecordedBlob(null);

    setRecordingMetadata((prev) => ({
      ...prev,
      finishedAt: null,
      fileSizeBytes: null,
    }));

    chunksRef.current = [];

    if (previewRef.current) {
      previewRef.current.pause();
      previewRef.current.removeAttribute("src");
      previewRef.current.load();
    }

    if (videoRef.current && streamRef.current) {
      videoRef.current.srcObject = streamRef.current;
    }
  }

  function stopRecording() {
    if (
      recorderRef.current &&
      recorderRef.current.state !== "inactive"
    ) {
      recorderRef.current.stop();
    }

    recordingActiveRef.current = false;
    const speechOnsetMs = speechOnsetRef.current === null || recordingStartRef.current === null
      ? null : Math.max(0, Math.round(speechOnsetRef.current - recordingStartRef.current));
    setRecordingMetadata((prev) => ({
      ...(prev || {}),
      speechTiming: {
        method: "adaptive-energy-onset",
        speechOnsetMs,
        targetDurationMs: targetMs || null,
        minimumDurationMs: minMs,
        timerMode,
        note: timerMode === "speech"
          ? "Approximate audio-energy onset; manual review recommended"
          : "Timer starts when recording begins; not a speech-onset measurement",
      },
    }));
    setIsRecording(false);
  }


  async function submitVideo() {
    if (!recordedBlob || isSubmitting) {
      if (!recordedBlob) {
        alert("녹화된 영상이 없습니다.");
      }
      return;
    }

    uploadStartRef.current = Date.now();
    setUploadElapsed(0);
    setIsSubmitting(true);

    try {
      const formData = new FormData();

      const extension =
        recordedBlob.type?.includes("mp4")
          ? "mp4"
          : "webm";

      formData.append(
        "video",
        recordedBlob,
        `recording.${extension}`
      );

      const metadata = {
        ...(recordingMetadata || {}),

        participantId,

        task: {
          id: task.id,
          title: task.title,
        },

        item: {
          id: item.id,
          type: item.type,
          prompt: item.prompt ?? null,
          imageSrc: item.imageSrc ?? null,
        },
      };

      formData.append(
        "metadata",
        JSON.stringify(metadata)
      );

      const API_BASE_URL =
        import.meta.env.VITE_API_BASE_URL;

      // 개인식별정보 대신, 이번 업로드만 추적하는 임시 ID.
      const uploadTrace = typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID()
        : `u-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      console.info("[UPLOAD] start", {
        trace: uploadTrace,
        item: item.id,
        sizeMB: (recordedBlob.size / 1048576).toFixed(2),
      });

      const response = await fetch(
        `${API_BASE_URL}/api/recordings`,
        {
          method: "POST",
          headers: { "X-Upload-Trace": uploadTrace },
          body: formData,
        }
      );

      if (!response.ok) {
        throw new Error(
          `Upload failed: ${response.status}`
        );
      }

      const result = await response.json();

      console.info("[UPLOAD] complete", {
        trace: uploadTrace,
        elapsedSeconds: Math.round((Date.now() - uploadStartRef.current) / 1000),
      });
      console.log("Upload result:", result);

      onComplete();

    } catch (error) {
      console.error(error);
      alert("업로드에 실패했습니다. 다시 시도해 주세요.");
      setIsSubmitting(false);
    }
  }

  function downloadVideo() {
    if (!recordedBlob) return;

    const extension = getFileExtension(
      recordedBlob.type || mimeType
    );

    downloadBlob(
      recordedBlob,
      `pilot_test.${extension}`
    );
  }

  function downloadMetadata() {
    const extension = getFileExtension(
      recordedBlob?.type || mimeType
    );

    const metadata = {
      ...(recordingMetadata || {}),
      file: recordedBlob
        ? {
            name: `pilot_test.${extension}`,
            type: recordedBlob.type,
            sizeBytes: recordedBlob.size,
          }
        : null,
      savedAt: new Date().toISOString(),
    };

    const blob = new Blob(
      [JSON.stringify(metadata, null, 2)],
      {
        type: "application/json;charset=utf-8",
      }
    );

    downloadBlob(blob, "pilot_test.json");
  }

  return (
    <main className="record-page">
      <section className="instruction-panel">
        <div className="instruction-topbar">
          <button
            type="button"
            className="back-button"
            onClick={onBack}
            disabled={isSubmitting}
          >
            ← 처음으로
          </button>

          <div className="status-row">
            <span className="status-badge">
              {isSubmitting
                ? "파일 전송 중"
                : isRecording
                  ? "녹음 중"
                  : recordedUrl
                    ? "미리보기"
                    : "대기 중"}
            </span>

            {isRecording && (
              <span className="recording-dot">● REC</span>
            )}
          </div>
        </div>

        <div className="stimulus-container">
          <p className="task-instruction">
            {task.instruction}
          </p>

          {item.type === "text" && (
            <div className="stimulus-text">
              {item.prompt}
            </div>
          )}

          {item.type === "image" && (
            <img
              src={item.imageSrc}
              alt="설명할 그림"
              className="stimulus-image"
            />
          )}

          {item.type === "topic" && (
            <div className="stimulus-topic">
              {item.prompt}
            </div>
          )}
        </div>
      </section>

      <section className="camera-panel">
        <div ref={captureAreaRef} className="video-wrapper">

          {isRecording && (
            <div className="recording-overlay">
              <span className="recording-overlay-dot">●</span> 녹음 중
            </div>
          )}

          {isRecording && (
            <div className="live-qc-overlay" aria-label="녹음 상태 표시">
              <div className="live-qc-meter" aria-label="마이크 입력 레벨">
                <div className="live-qc-meter-track">
                  <div
                    className={`live-qc-meter-fill ${audioMeter.peakDb > -3 ? "is-clipping" : ""}`}
                    style={{ height: `${Math.max(0, Math.min(100, (audioMeter.levelDb - audioMeter.noiseDb + 6) / 36 * 100))}%` }}
                  />
                  <span className="live-qc-noise-line" style={{ bottom: `${6 / 36 * 100}%` }} />
                  <span className="live-qc-target-line" style={{ bottom: `${(6 + SPEECH_MARGIN_DB) / 36 * 100}%` }} />
                </div>
                <span className="live-qc-meter-label">MIC</span>
                {new URLSearchParams(window.location.search).has("qcdebug") && (
                  <span className="live-qc-meter-label" style={{ fontSize: 9, whiteSpace: "nowrap" }}>
                    {audioMonitorRef.current.baselineReady ? "ready" : "calibrating"} · {audioMeter.levelDb.toFixed(0)} / {audioMeter.noiseDb.toFixed(0)} / Δ{(audioMeter.levelDb - audioMeter.noiseDb).toFixed(1)} dB
                  </span>
                )}
              </div>
            </div>
          )}

          {isSubmitting && (
            <div className="upload-overlay">
              <div>파일 전송 중… {uploadElapsed}초</div>
              {uploadElapsed >= 30 && (
                <small>저장 완료 확인 중입니다. 새로고침하거나 다시 제출하지 마세요.</small>
              )}
            </div>
          )}

          {/* 실제 저장용 crop canvas — 화면에는 표시하지 않음 */}
          <canvas
            ref={recordCanvasRef}
            className="record-canvas"
            aria-hidden="true"
          />

          {/* LIVE CAMERA */}
          <video
            ref={videoRef}
            autoPlay
            muted
            playsInline
            className="camera-video camera-video-live"
            style={{
              display: recordedUrl ? "none" : "block",
            }}
          />

          {/* GUIDE */}
          {!recordedUrl && (
            <div className="guide-overlay">
              <img
                src={faceShoulderGuide}
                className="guide-image"
                alt=""
              />
              <p className="guide-text">
                얼굴과 어깨를 가이드에 맞춰 주세요
              </p>
            </div>
          )}

          {/* RECORDED PREVIEW */}
          <video
            ref={previewRef}
            src={recordedUrl || undefined}
            controls
            playsInline
            preload="auto"
            className="camera-video"
            style={{
              display: recordedUrl ? "block" : "none",
            }}
          />

        </div>



        {isRecording && targetMs > 0 && (
          <div className="speech-time-panel" aria-label="발화 시간 진행률">
            <div className="speech-time-head">
              <span>
                {!speechStarted
                  ? "발화 대기"
                  : speechElapsed >= targetMs
                    ? "목표 시간 도달"
                    : minMs !== null && speechElapsed >= minMs
                      ? "목표 구간 (20~25초)"
                      : timerMode === "recording"
                        ? "발음 진행 중"
                        : "발화 유지"}
              </span>
              <span>{(speechElapsed / 1000).toFixed(1)} / {(targetMs / 1000).toFixed(0)}초</span>
            </div>
            <div className="speech-time-track">
              <div
                className="speech-time-fill"
                style={{ width: `${Math.min(100, speechElapsed / targetMs * 100)}%` }}
              />
            </div>
          </div>
        )}

        <div className="button-bar">
          {!isCameraReady ? (
            <button
              className="primary-button"
              onClick={startCamera}
            >
              카메라 켜기
            </button>
          ) : recordedUrl ? (
            <>
              <button
                onClick={retake}
                disabled={isSubmitting}
              >
                다시 촬영
              </button>

              <button
                className="primary-button"
                onClick={submitVideo}
                disabled={isSubmitting}
              >
                {isSubmitting ? "파일 전송 중…" : "제출하기"}
              </button>
            </>
          ) : isRecording ? (
            <button
              className="primary-button"
              onClick={stopRecording}
            >
              촬영 종료
            </button>
          ) : (
            <button
              className="primary-button"
              onClick={startRecording}
            >
              촬영 시작
            </button>
          )}
        </div>


      </section>
    </main>
  );
}