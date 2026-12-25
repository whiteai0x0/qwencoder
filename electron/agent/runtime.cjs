function extractJsonCandidates(content) {
  const text = String(content || "").trim();
  if (!text) return [];
  const candidates = [];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1].trim());
  const tagged = text.match(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/i);
  if (tagged) candidates.push(tagged[1].trim());
  candidates.push(text);
  for (let start = 0; start < text.length; start++) {
    if (text[start] !== "{" && text[start] !== "[") continue;
    const opening = text[start], closing = opening === "{" ? "}" : "]";
    let depth = 0, inString = false, escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === opening) depth++;
      else if (ch === closing && --depth === 0) { candidates.push(text.slice(start, i + 1)); break; }
    }
  }
  return [...new Set(candidates)];
}

function normalizeToolCalls(message) {
  const native = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
  if (native.length) return native.map(call => ({ name: call.function?.name || call.name, args: call.function?.arguments ?? call.arguments ?? {} })).filter(call => typeof call.name === "string" && call.name.length);
  for (const candidate of extractJsonCandidates(message?.content)) {
    try {
      const parsed = JSON.parse(candidate), items = Array.isArray(parsed) ? parsed : [parsed];
      const calls = items.map(item => ({ name: item?.name || item?.function?.name, args: item?.arguments ?? item?.function?.arguments ?? item?.parameters ?? {} })).filter(item => typeof item.name === "string" && item.name.length);
      if (calls.length) return calls;
    } catch {}
  }
  return [];
}

function parseToolArgs(args) {
  if (typeof args === "string") {
    try { args = JSON.parse(args); } catch { throw new Error("The model returned invalid tool arguments."); }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Tool arguments must be a JSON object.");
  return args;
}

async function runAgentRuntime({ model, messages, tools, signal, executeTool, emit, task, maxIterations = 30, maxToolCalls = 60 }) {
  let completed = false;
  for (let step = 0; step < maxIterations; step++) {
    if (signal.aborted) break;
    task.recordIteration();
    emit.status(step === 0 ? "Understanding your request…" : "Reviewing results and deciding the next step…", "thinking");
    const response = await fetch("http://127.0.0.1:11434/api/chat", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages, tools, stream: false, options: { temperature: 0.2 } }), signal
    });
    if (!response.ok) throw new Error(`Ollama returned HTTP ${response.status}: ${await response.text()}`);
    const data = await response.json(), message = data.message || {}, calls = normalizeToolCalls(message);
    if (!calls.length) {
      const finalText = String(message.content || "").trim();
      if (finalText) emit.chunk(finalText);
      task.finish("completed");
      emit.status("Task complete", "complete");
      completed = true;
      break;
    }
    const assistantMessage = Array.isArray(message.tool_calls) && message.tool_calls.length ? message : {
      role: "assistant", content: "",
      tool_calls: calls.map((call, index) => ({ type: "function", function: { name: call.name, arguments: parseToolArgs(call.args) }, id: `local-${step}-${index}` }))
    };
    messages.push(assistantMessage);
    for (const call of calls) {
      if (signal.aborted || task.toolCalls >= maxToolCalls) break;
      const name = call.name;
      let args = {}, output;
      task.recordTool();
      try {
        args = parseToolArgs(call.args);
        emit.status(emit.toolStatusText(name), "tool");
        emit.tool({ name, args, status: "running" });
        output = await executeTool(name, args);
        emit.tool({ name, args, status: "done", output: String(output).slice(0, 14000) });
      } catch (error) {
        output = `Tool error: ${error.message}`;
        emit.tool({ name, args, status: "error", output });
      }
      messages.push({ role: "tool", content: String(output), tool_name: name });
      if (task.toolCalls >= maxToolCalls) break;
    }
    if (task.toolCalls >= maxToolCalls) {
      task.finish("limit_reached");
      messages.push({ role: "user", content: "The tool safety limit was reached. Summarize completed work and remaining work; do not request more tools." });
      emit.status("Reached the tool safety limit", "warning");
      break;
    }
  }
  if (signal.aborted) {
    task.finish("cancelled");
    emit.chunk("Task stopped. Approved changes already made remain in the project.");
    emit.status("Stopped by you", "stopped");
  } else if (!completed && task.status === "running") {
    task.finish("limit_reached");
    emit.status("Preparing a summary of verified progress…", "thinking");
    messages.push({ role: "user", content: "The agent iteration limit was reached. Summarize verified progress and remaining work. Do not request more tools." });
    const response = await fetch("http://127.0.0.1:11434/api/chat", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages, stream: false, options: { temperature: 0.2 } }), signal
    });
    if (response.ok) {
      const data = await response.json();
      if (data.message?.content) emit.chunk(String(data.message.content).trim());
    } else emit.chunk("The agent reached its safety limit. Review the current changes and continue with a smaller task.");
  }
  return { taskId: task.id, status: task.status, iterations: task.iteration, toolCalls: task.toolCalls, startedAt: task.startedAt, updatedAt: task.updatedAt };
}

module.exports = { runAgentRuntime, normalizeToolCalls, parseToolArgs };
