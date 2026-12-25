const TERMINAL = new Set(["completed", "failed", "cancelled", "limit_reached"]);

function createTaskState({ id, prompt, model, workspace }) {
  const now = new Date().toISOString();
  return {
    id, prompt, model, workspace,
    status: "running",
    iteration: 0,
    toolCalls: 0,
    startedAt: now,
    updatedAt: now,
    error: null,
    finish(status, error = null) {
      if (!TERMINAL.has(status)) throw new Error(`Invalid terminal task status: ${status}`);
      if (TERMINAL.has(this.status)) return;
      this.status = status;
      this.error = error ? String(error) : null;
      this.updatedAt = new Date().toISOString();
    },
    recordIteration() { this.iteration += 1; this.updatedAt = new Date().toISOString(); },
    recordTool() { this.toolCalls += 1; this.updatedAt = new Date().toISOString(); }
  };
}

module.exports = { createTaskState };
