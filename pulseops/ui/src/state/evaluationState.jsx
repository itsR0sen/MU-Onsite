import React, { createContext, useCallback, useContext, useEffect, useReducer } from "react";
import { evaluationService } from "../api/evaluationService.js";
import { FILE_STATUSES } from "../contracts/evaluationContracts.js";

const EvaluationContext = createContext(null);

const initialState = {
  flowStep: "submit", // "submit" | "review" | "evaluating" | "results"
  files: [],
  validationResults: {},
  validationSummary: {
    total: 0,
    validCount: 0,
    warningCount: 0,
    invalidCount: 0,
    unsupportedCount: 0,
    localOnly: true,
  },
  validating: false,
  selectedFileId: null,
  mockProfile: "standard",
  currentRunId: null,
  progress: null,
  currentResult: null,
  historyRuns: [],
  toast: null,
};

function reducer(state, action) {
  switch (action.type) {
    case "SET_FLOW_STEP":
      return { ...state, flowStep: action.step };
    case "SET_VALIDATING":
      return { ...state, validating: action.value };
    case "SET_FILES_AND_VALIDATION": {
      const { files, results, summary, selectId } = action.payload;
      const nextSelected =
        selectId && files.some((f) => f.id === selectId)
          ? selectId
          : files.some((f) => f.id === state.selectedFileId)
          ? state.selectedFileId
          : files[0]?.id || null;
      return {
        ...state,
        files,
        validationResults: results,
        validationSummary: summary,
        selectedFileId: nextSelected,
        validating: false,
      };
    }
    case "SELECT_FILE":
      return { ...state, selectedFileId: action.fileId };
    case "SET_MOCK_PROFILE":
      return { ...state, mockProfile: action.profileKey };
    case "START_EVALUATION":
      return {
        ...state,
        flowStep: "evaluating",
        currentRunId: action.runId,
        progress: null,
        currentResult: null,
      };
    case "SET_PROGRESS":
      return { ...state, progress: action.progress };
    case "SET_RESULT":
      return {
        ...state,
        currentRunId: action.result.id,
        currentResult: action.result,
        flowStep: action.goToResults ? "results" : state.flowStep,
      };
    case "SET_HISTORY":
      return { ...state, historyRuns: action.runs };
    case "SET_TOAST":
      return { ...state, toast: action.toast };
    case "RESET_NEW_EVALUATION":
      return {
        ...state,
        flowStep: "submit",
        files: [],
        validationResults: {},
        validationSummary: initialState.validationSummary,
        selectedFileId: null,
        currentRunId: null,
        progress: null,
        currentResult: null,
      };
    default:
      return state;
  }
}

function getExtension(name = "") {
  const idx = name.lastIndexOf(".");
  return idx > 0 ? name.slice(idx).toLowerCase() : "";
}

export function EvaluationProvider({ children }) {
  const [state, dispatch] = useReducer(reducer, initialState);

  const refreshHistory = useCallback(async () => {
    const runs = await evaluationService.listRuns();
    dispatch({ type: "SET_HISTORY", runs });
  }, []);

  useEffect(() => {
    refreshHistory();
  }, [refreshHistory]);

  // Auto-dismiss non-blocking confirmation toasts
  useEffect(() => {
    if (!state.toast) return undefined;
    const t = setTimeout(() => dispatch({ type: "SET_TOAST", toast: null }), 3500);
    return () => clearTimeout(t);
  }, [state.toast]);

  // Poll mock evaluation progress while in the "evaluating" step
  useEffect(() => {
    if (state.flowStep !== "evaluating" || !state.currentRunId) return undefined;
    let cancelled = false;

    const poll = async () => {
      try {
        const prog = await evaluationService.getProgress(state.currentRunId);
        if (cancelled) return;
        dispatch({ type: "SET_PROGRESS", progress: prog });
        if (prog.status === "completed" || prog.status === "halted") {
          const result = await evaluationService.getResults(state.currentRunId);
          if (cancelled) return;
          dispatch({ type: "SET_RESULT", result, goToResults: false });
          refreshHistory();
        }
      } catch {
        // Keep current state cleanly without crashing UI
      }
    };

    poll();
    const timer = setInterval(poll, 350);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [state.flowStep, state.currentRunId, refreshHistory]);

  const validateAndCommitFiles = useCallback(async (nextFiles, selectId = null) => {
    dispatch({ type: "SET_VALIDATING", value: true });
    // Mark new entries as Processing immediately
    const staged = nextFiles.map((f) => ({
      ...f,
      status: f.status || FILE_STATUSES.PROCESSING,
    }));
    const { files, results, summary } = await evaluationService.validate(staged);
    dispatch({
      type: "SET_FILES_AND_VALIDATION",
      payload: { files, results, summary, selectId },
    });
    return { files, results, summary };
  }, []);

  const addFiles = useCallback(
    async (fileList) => {
      const raw = Array.from(fileList || []);
      if (raw.length === 0) return;
      const now = new Date().toISOString();
      const newEntries = raw.map((file, i) => ({
        id: `ev-${Date.now()}-${Math.random().toString(36).slice(2, 7)}-${i}`,
        name: file.name,
        extension: getExtension(file.name),
        sizeBytes: file.size ?? 0,
        mimeType: file.type || "application/octet-stream",
        source: "upload",
        addedAt: now,
        status: FILE_STATUSES.PROCESSING,
        rawFile: file,
      }));
      const merged = [...state.files, ...newEntries];
      await validateAndCommitFiles(merged, newEntries[0].id);
    },
    [state.files, validateAndCommitFiles]
  );

  const addPastedText = useCallback(
    async (text, label = "") => {
      const trimmed = (text || "").trim();
      if (!trimmed) return;
      const cleanLabel = (label || "").trim();
      let ext = ".txt";
      if (cleanLabel && getExtension(cleanLabel)) {
        ext = getExtension(cleanLabel);
      } else if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        const lines = trimmed.split(/\r?\n/).filter((l) => l.trim());
        ext = lines.length > 1 && trimmed.startsWith("{") && !trimmed.endsWith("]") ? ".jsonl" : ".json";
      } else if (/^[\w-]+:\s/m.test(trimmed)) {
        ext = ".yaml";
      }
      const name = cleanLabel
        ? getExtension(cleanLabel)
          ? cleanLabel
          : `${cleanLabel}${ext}`
        : `pasted-evidence-${state.files.length + 1}${ext}`;
      const blob = new Blob([text], { type: "text/plain" });
      const entry = {
        id: `paste-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name,
        extension: getExtension(name),
        sizeBytes: blob.size,
        mimeType: "text/plain",
        source: "paste",
        addedAt: new Date().toISOString(),
        status: FILE_STATUSES.PROCESSING,
        rawFile: blob,
      };
      const merged = [...state.files, entry];
      await validateAndCommitFiles(merged, entry.id);
      dispatch({
        type: "SET_TOAST",
        toast: { id: Date.now(), message: `Added ${name} from paste` },
      });
    },
    [state.files, validateAndCommitFiles]
  );

  const removeFile = useCallback(
    async (fileId) => {
      const target = state.files.find((f) => f.id === fileId);
      const remaining = state.files.filter((f) => f.id !== fileId);
      await validateAndCommitFiles(remaining);
      if (target) {
        dispatch({
          type: "SET_TOAST",
          toast: { id: Date.now(), message: `Removed ${target.name}` },
        });
      }
    },
    [state.files, validateAndCommitFiles]
  );

  const clearFiles = useCallback(async () => {
    if (state.files.length === 0) return;
    await validateAndCommitFiles([]);
    dispatch({
      type: "SET_TOAST",
      toast: { id: Date.now(), message: "Cleared staged evidence" },
    });
  }, [state.files.length, validateAndCommitFiles]);

  const startEvaluation = useCallback(
    async (overrideProfileKey = null) => {
      const profileKey = overrideProfileKey || state.mockProfile;
      const validFiles = state.files.filter(
        (f) => state.validationResults[f.id]?.isValidForSubmit
      );
      if (validFiles.length === 0) return;
      const { runId } = await evaluationService.start(validFiles, { profileKey });
      dispatch({ type: "START_EVALUATION", runId });
    },
    [state.files, state.mockProfile, state.validationResults]
  );

  const openResultRun = useCallback(async (runId) => {
    const result = await evaluationService.getResults(runId);
    dispatch({ type: "SET_RESULT", result, goToResults: true });
  }, []);

  const approvePlan = useCallback(
    async (runId, payload) => {
      try {
        const updated = await evaluationService.approvePlan(runId, payload);
        dispatch({ type: "SET_RESULT", result: updated, goToResults: false });
        await refreshHistory();
        dispatch({
          type: "SET_TOAST",
          toast: {
            id: Date.now(),
            kind: "success",
            message: `Remediation plan ${payload.decision} by ${payload.role || "SRE"}.`,
          },
        });
        return updated;
      } catch (err) {
        const latest = await evaluationService.getResults(runId).catch(() => null);
        if (latest) dispatch({ type: "SET_RESULT", result: latest, goToResults: false });
        dispatch({
          type: "SET_TOAST",
          toast: {
            id: Date.now(),
            kind: "error",
            message: `[${err?.code || "ERROR"}] ${err?.message || "Approval failed"}`,
          },
        });
        throw err;
      }
    },
    [refreshHistory]
  );

  const executeAction = useCallback(
    async (runId, payload) => {
      try {
        const res = await evaluationService.executeAction(runId, payload);
        dispatch({ type: "SET_RESULT", result: res.run, goToResults: false });
        await refreshHistory();
        dispatch({
          type: "SET_TOAST",
          toast: {
            id: Date.now(),
            kind: "success",
            message: res.replayed
              ? `Idempotent replay suppressed duplicate execution (${res.action?.idempotencyKey}).`
              : `Executed ${res.action?.action} with human consent.`,
          },
        });
        return res;
      } catch (err) {
        const latest = await evaluationService.getResults(runId).catch(() => null);
        if (latest) dispatch({ type: "SET_RESULT", result: latest, goToResults: false });
        dispatch({
          type: "SET_TOAST",
          toast: {
            id: Date.now(),
            kind: "error",
            message: `[${err?.code || "ERROR"}] ${err?.message || "Execution refused"}`,
          },
        });
        throw err;
      }
    },
    [refreshHistory]
  );

  const verifyRecovery = useCallback(
    async (runId, payload) => {
      try {
        const updated = await evaluationService.verifyRecovery(runId, payload);
        dispatch({ type: "SET_RESULT", result: updated, goToResults: false });
        await refreshHistory();
        dispatch({
          type: "SET_TOAST",
          toast: {
            id: Date.now(),
            kind: "success",
            message: payload.recovered
              ? "Hold-period recovery verified; ready for human closure."
              : "Symptom persisted during hold check; marked Recovery Not Verified.",
          },
        });
        return updated;
      } catch (err) {
        dispatch({
          type: "SET_TOAST",
          toast: {
            id: Date.now(),
            kind: "error",
            message: `[${err?.code || "ERROR"}] ${err?.message || "Verification failed"}`,
          },
        });
        throw err;
      }
    },
    [refreshHistory]
  );

  const value = {
    ...state,
    profiles: evaluationService.getMockProfiles(),
    setFlowStep: (step) => dispatch({ type: "SET_FLOW_STEP", step }),
    selectFile: (fileId) => dispatch({ type: "SELECT_FILE", fileId }),
    setMockProfile: (profileKey) => dispatch({ type: "SET_MOCK_PROFILE", profileKey }),
    addFiles,
    addPastedText,
    removeFile,
    clearFiles,
    startEvaluation,
    openResultRun,
    approvePlan,
    executeAction,
    verifyRecovery,
    viewCurrentResults: () => dispatch({ type: "SET_FLOW_STEP", step: "results" }),
    startNewEvaluation: () => dispatch({ type: "RESET_NEW_EVALUATION" }),
    dismissToast: () => dispatch({ type: "SET_TOAST", toast: null }),
  };

  return <EvaluationContext.Provider value={value}>{children}</EvaluationContext.Provider>;
}

export function useEvaluation() {
  const ctx = useContext(EvaluationContext);
  if (!ctx) throw new Error("useEvaluation must be used inside EvaluationProvider");
  return ctx;
}
