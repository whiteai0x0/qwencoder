const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeToolCalls, parseToolArgs } = require("./runtime.cjs");
const { createTaskState } = require("./task-state.cjs");

test("normalizes native Ollama tool calls", () => {
  const calls = normalizeToolCalls({ tool_calls: [{ function: { name: "read_file", arguments: { path: "src/App.tsx" } } }] });
  assert.deepEqual(calls, [{ name: "read_file", args: { path: "src/App.tsx" } }]);
});

test("normalizes JSON fallback tool calls", () => {
  const calls = normalizeToolCalls({ content: '```json\n{"name":"list_files","arguments":{"path":"src"}}\n```' });
  assert.deepEqual(calls, [{ name: "list_files", args: { path: "src" } }]);
});

test("rejects malformed tool arguments", () => {
  assert.throws(() => parseToolArgs("{broken"), /invalid tool arguments/i);
  assert.throws(() => parseToolArgs([]), /JSON object/i);
});

test("tracks task lifecycle and refuses a second terminal transition", () => {
  const task = createTaskState({ id: "test", prompt: "test", model: "qwen", workspace: "." });
  task.recordIteration(); task.recordTool(); task.finish("completed"); task.finish("failed", "late error");
  assert.equal(task.status, "completed"); assert.equal(task.iteration, 1); assert.equal(task.toolCalls, 1);
});
