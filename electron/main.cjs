const { app, BrowserWindow, dialog, ipcMain } = require("electron");
const path = require("node:path");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const crypto = require("node:crypto");
const { createTaskState } = require("./agent/task-state.cjs");
const { runAgentRuntime } = require("./agent/runtime.cjs");
const { buildProjectContext } = require("./agent/context-engine.cjs");
const { spawn } = require("node:child_process");
let mainWindow;
let shell;
const approvalWaiters = new Map();
const activeAgents = new Map();
const activeAgentProcesses = new Map();
let approvalSequence = 0;
function requestApproval(event, details, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve(false);
    const id = `approval-${++approvalSequence}`;
    approvalWaiters.set(id, resolve);
    event.sender.send("agent:approval-request", { id, ...details });
    const timer = setTimeout(() => { if (approvalWaiters.has(id)) { approvalWaiters.delete(id); resolve(false); } }, 120000);
    const original = resolve;
    const finish = value => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); original(value); };
    const onAbort = () => { approvalWaiters.delete(id); finish(false); };
    approvalWaiters.set(id, finish);
    signal?.addEventListener("abort", onAbort, {once:true});
  });
}
ipcMain.on("agent:approval-response", (_event, {id, approved}) => { const done=approvalWaiters.get(id); if(done){approvalWaiters.delete(id);done(approved===true);} });
function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}
function canonicalPathAllowMissing(targetPath) {
  let current = path.resolve(targetPath);
  const tail = [];
  while (true) {
    try { fsSync.lstatSync(current); break; }
    catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      const parent = path.dirname(current);
      if (parent === current) throw new Error("Unable to resolve workspace path.");
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
  // realpath also resolves symlinks; dangling symlinks fail closed here.
  const realParent = fsSync.realpathSync.native(current);
  return path.join(realParent, ...tail);
}
function safePath(rootPath, targetPath) {
  const root = fsSync.realpathSync.native(path.resolve(rootPath));
  const target = canonicalPathAllowMissing(targetPath);
  if (!inside(root, target)) throw new Error("Access outside the selected project is not allowed (including symbolic links).");
  return { root, target };
}
async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1550, height: 960, minWidth: 1050, minHeight: 650,
    backgroundColor: "#1e1e1e", title: "Qwen Code Studio",
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  if (process.env.VITE_DEV_SERVER_URL) await mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  else await mainWindow.loadFile(path.join(__dirname, "../dist/index.html"));
  mainWindow.on("closed", () => { mainWindow = null; if (shell) { shell.kill(); shell = null; } });
}
ipcMain.handle("project:open", async () => {
  const result = await dialog.showOpenDialog(mainWindow, { title: "Open Project Folder", properties: ["openDirectory"] });
  if (result.canceled || !result.filePaths[0]) return null;
  return { name: path.basename(result.filePaths[0]), path: result.filePaths[0] };
});
ipcMain.handle("project:list", async (_e, dirPath) => {
  const dir = path.resolve(dirPath);
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const ignored = new Set(["node_modules", ".git", "dist", "build", ".venv", "__pycache__", ".next"]);
  return entries.filter(x => !ignored.has(x.name) && !x.name.startsWith("."))
    .sort((a,b) => Number(b.isDirectory())-Number(a.isDirectory()) || a.name.localeCompare(b.name))
    .map(x => ({ name:x.name, path:path.join(dir,x.name), type:x.isDirectory()?"directory":"file" }));
});
ipcMain.handle("file:read", async (_e, rootPath, filePath) => {
  const {target}=safePath(rootPath,filePath); const st=await fs.stat(target);
  if (!st.isFile() || st.size>2_000_000) throw new Error("File is not readable or exceeds 2 MB.");
  return fs.readFile(target,"utf8");
});
ipcMain.handle("file:write", async (_e, rootPath, filePath, content) => {
  if(typeof content!=="string") throw new Error("Invalid content.");
  const {target}=safePath(rootPath,filePath); await fs.writeFile(target,content,"utf8"); return true;
});
ipcMain.handle("file:create", async (_e, rootPath, targetPath, kind) => {
  const {target}=safePath(rootPath,targetPath);
  if(kind==="directory") await fs.mkdir(target,{recursive:false});
  else await fs.writeFile(target,"","utf8");
  return true;
});
ipcMain.handle("git:status", async (_e, rootPath) => {
  const {target}=safePath(rootPath,rootPath);
  const {spawnSync}=require("node:child_process");
  const run=(args)=>{const r=spawnSync("git",args,{cwd:target,encoding:"utf8",timeout:15000,windowsHide:true,maxBuffer:1024*1024}); if(r.error) throw r.error; if(r.status!==0 && args[0]!=="status") throw new Error(r.stderr||`git ${args.join(" ")} failed`); return {code:r.status,stdout:r.stdout||"",stderr:r.stderr||""};};
  const status=run(["status","--short","--branch"]);
  const branch=run(["branch","--show-current"]);
  return {status:status.stdout,branch:branch.stdout.trim()||"(detached HEAD)"};
});
ipcMain.handle("git:diff", async (_e, rootPath) => {
  const {target}=safePath(rootPath,rootPath); const {spawnSync}=require("node:child_process");
  const r=spawnSync("git",["diff","--no-ext-diff","--"],{cwd:target,encoding:"utf8",timeout:15000,windowsHide:true,maxBuffer:2*1024*1024});
  if(r.error) throw r.error; return {diff:r.stdout||"",stderr:r.stderr||""};
});
ipcMain.handle("terminal:start", async (_e, cwd) => {
  if(shell) shell.kill();
  const workdir = cwd && await fs.stat(cwd).then(s=>s.isDirectory()).catch(()=>false) ? cwd : app.getPath("home");
  shell=spawn("powershell.exe",["-NoLogo","-NoProfile","-NoExit","-Command",`Set-Location -LiteralPath '${workdir.replace(/'/g,"''")}'; Write-Host 'Qwen Code Studio PowerShell'`],{cwd:workdir,windowsHide:true});
  shell.stdout.on("data",d=>mainWindow?.webContents.send("terminal:data",d.toString()));
  shell.stderr.on("data",d=>mainWindow?.webContents.send("terminal:data",d.toString()));
  shell.on("exit",c=>mainWindow?.webContents.send("terminal:data",`\r\n[PowerShell exited: ${c}]\r\n`));
  return true;
});
ipcMain.on("terminal:input",(_e,text)=>{ if(shell && typeof text==="string") shell.stdin.write(text); });
ipcMain.handle("terminal:stop",()=>{ if(shell){shell.kill();shell=null;} return true; });
ipcMain.handle("ollama:models",async()=>{
  const response=await fetch("http://127.0.0.1:11434/api/tags");
  if(!response.ok) throw new Error(`Ollama returned HTTP ${response.status}`);
  const data=await response.json(); return (data.models||[]).map(m=>m.name);
});
ipcMain.handle("ollama:chat",async(event,{model,messages})=>{
  if(!model || !Array.isArray(messages)) throw new Error("Select an Ollama model first.");
  const controller=new AbortController(); activeAgents.set(event.sender.id,controller);
  try {
    const response=await fetch("http://127.0.0.1:11434/api/chat",{
      method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({model,messages,stream:true}),signal:controller.signal
    });
    if(!response.ok) throw new Error(`Ollama returned HTTP ${response.status}: ${await response.text()}`);
    const reader=response.body.getReader(), decoder=new TextDecoder(); let buffer="";
    while(true){
      const {done,value}=await reader.read(); if(done) break;
      buffer+=decoder.decode(value,{stream:true});
      const lines=buffer.split("\n"); buffer=lines.pop()||"";
      for(const line of lines){ if(!line.trim()) continue; const chunk=JSON.parse(line);
        const content=chunk.message?.content||"";
        if(content) event.sender.send("ollama:chunk",content);
      }
    }
    if(buffer.trim()){const chunk=JSON.parse(buffer); if(chunk.message?.content) event.sender.send("ollama:chunk",chunk.message.content);}
  } catch(error) {
    if(error.name!=="AbortError") throw error;
    event.sender.send("ollama:chunk","\nStopped by you.");
  } finally { activeAgents.delete(event.sender.id); event.sender.send("ollama:done"); }
  return true;
});

const AGENT_TOOLS = [
  {type:"function",function:{name:"get_project_context",description:"Build a bounded overview of the selected project, including its file tree and important instructions/manifests. Use path to focus on a subdirectory and focus to describe the task area.",parameters:{type:"object",properties:{path:{type:"string",description:"Optional project-relative directory to focus on"},focus:{type:"string",description:"Optional short description of the task area"}},required:[]}}},
  {type:"function",function:{name:"list_files",description:"List files and folders in the selected project. Use relative paths; omit path for project root.",parameters:{type:"object",properties:{path:{type:"string",description:"Relative directory path, default project root"}},required:[]}}},
  {type:"function",function:{name:"read_file",description:"Read a UTF-8 text file from the selected project. Use this to inspect source code and configuration before explaining or changing it.",parameters:{type:"object",properties:{path:{type:"string",description:"Relative file path"}},required:["path"]}}},
  {type:"function",function:{name:"search_files",description:"Search text inside project files for a word, phrase, function, component, or symbol. Skips dependencies and generated folders.",parameters:{type:"object",properties:{query:{type:"string",description:"Text to search for"},path:{type:"string",description:"Optional project-relative directory to search"}},required:["query"]}}},
  {type:"function",function:{name:"create_directory",description:"Create a new folder inside the selected project. Use this when organizing a project into folders.",parameters:{type:"object",properties:{path:{type:"string",description:"Project-relative folder path"}},required:["path"]}}},
  {type:"function",function:{name:"write_file",description:"Propose a new or replacement UTF-8 text file. Parent folders are created automatically. The user must approve before it is written.",parameters:{type:"object",properties:{path:{type:"string"},content:{type:"string"}},required:["path","content"]}}},
  {type:"function",function:{name:"apply_patch",description:"Safely replace an exact text fragment in a project file. Provide the exact current text and its replacement. The operation fails if the original text is missing or appears more than once. The user must approve the change.",parameters:{type:"object",properties:{path:{type:"string"},oldText:{type:"string"},newText:{type:"string"}},required:["path","oldText","newText"]}}},
  {type:"function",function:{name:"install_software",description:"Install software on Windows using Windows Package Manager (winget). First check whether the software is already installed. Use a verified winget package ID. The user must approve installation.",parameters:{type:"object",properties:{packageId:{type:"string",description:"Exact winget package ID, for example Python.Python.3.13"},displayName:{type:"string",description:"Software name shown to the user"}},required:["packageId","displayName"]}}},
  {type:"function",function:{name:"git_status",description:"Show current Git branch and working-tree status.",parameters:{type:"object",properties:{},required:[]}}},
  {type:"function",function:{name:"git_diff",description:"Show unstaged Git changes.",parameters:{type:"object",properties:{},required:[]}}},
  {type:"function",function:{name:"run_command",description:"Run a command in the selected project. Supported executables: npm, npx, node, python, py, git, winget, where.exe. Pass arguments separately. Commands require user approval; shell chaining and redirection are not supported.",parameters:{type:"object",properties:{executable:{type:"string",enum:["npm","npx","node","python","py","git","winget","where.exe"]},args:{type:"array",items:{type:"string"}}},required:["executable","args"]}}}
];
function relativeTarget(root, rel="") {
  if (typeof rel !== "string" || path.isAbsolute(rel)) throw new Error("Use a project-relative path.");
  return safePath(root, path.resolve(root, rel));
}
async function runAgentTool(event, root, name, args, signal) {
  if (name === "get_project_context") {
    return await buildProjectContext(root, {path:args.path||"",focus:args.focus||""});
  }
  if (name === "list_files") {
    const {target}=relativeTarget(root,args.path||"");
    const rows=[];
    async function walk(dir, prefix="") {
      const items=await fs.readdir(dir,{withFileTypes:true});
      for (const item of items) {
        if (item.name.startsWith(".") || ["node_modules","dist","build",".venv","__pycache__"].includes(item.name)) continue;
        const rel=path.join(prefix,item.name);
        rows.push({path:rel,type:item.isDirectory()?"directory":"file"});
        if(item.isDirectory() && rows.length<500) await walk(path.join(dir,item.name),rel);
        if(rows.length>=500) return;
      }
    }
    await walk(target); return JSON.stringify(rows);
  }
  if (name === "read_file") {
    const {target}=relativeTarget(root,args.path); const st=await fs.stat(target);
    if(!st.isFile() || st.size>500000) throw new Error("File is missing, not a regular file, or larger than 500 KB.");
    return await fs.readFile(target,"utf8");
  }
  if (name === "search_files") {
    if (typeof args.query !== "string" || !args.query.trim()) throw new Error("A non-empty search query is required.");
    const {target}=relativeTarget(root,args.path||"");
    const ignored=new Set(["node_modules",".git","dist","build",".venv","__pycache__",".next","coverage"]);
    const allowedExt=new Set([".ts",".tsx",".js",".jsx",".json",".css",".html",".md",".py",".yml",".yaml",".toml",".cjs",".mjs",".sql",".txt"]);
    const matches=[]; const needle=args.query.toLowerCase();
    async function scan(dir, rel="") {
      if(matches.length>=100) return;
      let items; try { items=await fs.readdir(dir,{withFileTypes:true}); } catch { return; }
      for(const item of items) {
        if(matches.length>=100) return;
        if(item.name.startsWith(".") || ignored.has(item.name)) continue;
        const full=path.join(dir,item.name), childRel=path.join(rel,item.name);
        if(item.isDirectory()) { await scan(full,childRel); continue; }
        if(!allowedExt.has(path.extname(item.name).toLowerCase())) continue;
        try {
          const stat=await fs.stat(full); if(stat.size>300000) continue;
          const content=await fs.readFile(full,"utf8");
          const lines=content.split(/\r?\n/);
          for(let i=0;i<lines.length;i++) if(lines[i].toLowerCase().includes(needle)) {
            matches.push({file:childRel,line:i+1,text:lines[i].trim().slice(0,300)});
            if(matches.length>=100) break;
          }
        } catch {}
      }
    }
    await scan(target);
    return JSON.stringify({query:args.query,matches,limited:matches.length>=100});
  }
  if (name === "git_status") {
    const {spawnSync}=require("node:child_process"); const r=spawnSync("git",["status","--short","--branch"],{cwd:root,encoding:"utf8",timeout:15000,windowsHide:true});
    if(r.error) throw r.error; return r.stdout || "Working tree clean.";
  }
  if (name === "git_diff") {
    const {spawnSync}=require("node:child_process"); const r=spawnSync("git",["diff","--no-ext-diff","--"],{cwd:root,encoding:"utf8",timeout:15000,windowsHide:true,maxBuffer:2*1024*1024});
    if(r.error) throw r.error; return r.stdout || "No unstaged changes.";
  }
  if (name === "create_directory") {
    const {target}=relativeTarget(root,args.path);
    const approved=await requestApproval(event,{kind:"file",title:"Approve folder creation",description:`Create folder:\n${args.path}`},signal);
    if(!approved) return `User rejected creating ${args.path}. Do not retry unless asked.`;
    await fs.mkdir(target,{recursive:true});
    return `Created folder ${args.path}.`;
  }
  if (name === "install_software") {
    const packageId=String(args.packageId||"").trim();
    const displayName=String(args.displayName||packageId).trim();
    if(!/^[A-Za-z0-9][A-Za-z0-9._-]{1,100}$/.test(packageId)) throw new Error("Invalid winget package ID.");
    const {spawnSync}=require("node:child_process");
    // Check common Python launchers first so an existing installation is not duplicated.
    if(/python/i.test(displayName) || /python/i.test(packageId)) {
      for(const executable of ["py","python"]) {
        const check=spawnSync(executable,["--version"],{cwd:root,encoding:"utf8",timeout:10000,windowsHide:true});
        if(check.status===0) return `Python is already installed: ${(check.stdout||check.stderr||"").trim()}. No installation was needed.`;
      }
    }
    const wingetCheck=spawnSync("winget",["--version"],{cwd:root,encoding:"utf8",timeout:10000,windowsHide:true});
    if(wingetCheck.error || wingetCheck.status!==0) throw new Error("Windows Package Manager (winget) is unavailable. Install or enable App Installer, then try again.");
    const commandArgs=["install","--id",packageId,"--exact","--accept-source-agreements","--accept-package-agreements"];
    const approved=await requestApproval(event,{kind:"command",title:`Approve installation: ${displayName}`,description:`Windows software installation via winget\nPackage: ${displayName}\nPackage ID: ${packageId}\nCommand: winget ${commandArgs.join(" ")}`},signal);
    if(!approved) return `User rejected installing ${displayName}. Do not retry unless explicitly asked.`;
    const child=spawn("winget",commandArgs,{cwd:root,windowsHide:true});
    activeAgentProcesses.set(event.sender.id,child);
    const result=await new Promise(resolve=>{
      let stdout="",stderr="",settled=false;
      const finish=value=>{if(settled)return;settled=true;clearTimeout(timer);resolve(value);};
      const timer=setTimeout(()=>{child.kill();finish({exitCode:null,stdout,stderr,error:"Installation timed out after 10 minutes."});},600000);
      child.stdout?.on("data",chunk=>{stdout=(stdout+chunk.toString()).slice(-16000);event.sender.send("agent:status",{message:"Installing software…","phase":"tool"});});
      child.stderr?.on("data",chunk=>{stderr=(stderr+chunk.toString()).slice(-16000);});
      child.on("error",error=>finish({exitCode:null,stdout,stderr,error:error.message}));
      child.on("close",code=>finish({exitCode:code,stdout,stderr}));
    });
    activeAgentProcesses.delete(event.sender.id);
    if(result.exitCode===0) return JSON.stringify({success:true,software:displayName,packageId,...result,verification:"Run a version check in a new terminal; PATH changes may require restarting the terminal or app."});
    return JSON.stringify({success:false,software:displayName,packageId,...result});
  }
  if (name === "write_file") {
    if(typeof args.content!=="string" || args.content.length>500000) throw new Error("Invalid content or file exceeds 500 KB.");
    const {target}=relativeTarget(root,args.path);
    const previous=await fs.readFile(target,"utf8").catch(()=>"");
    const preview=`File: ${args.path}\nAction: ${previous ? "UPDATE" : "CREATE"}\nPrevious size: ${previous.length} characters\nNew size: ${args.content.length} characters\n\nPreview (first 1200 new characters):\n${args.content.slice(0,1200)}`;
    const approved=await requestApproval(event,{kind:"file",title:`Approve ${previous ? "file update" : "new file"}`,description:preview},signal);
    if(!approved) return `User rejected the change to ${args.path}. Do not retry unless the user asks.`;
    await fs.mkdir(path.dirname(target),{recursive:true}); await fs.writeFile(target,args.content,"utf8");
    return `Saved ${args.path} (${args.content.length} characters).`;
  }
  if (name === "apply_patch") {
    if (typeof args.oldText !== "string" || !args.oldText.length || typeof args.newText !== "string") throw new Error("Patch requires non-empty oldText and string newText.");
    if (args.oldText.length > 200000 || args.newText.length > 200000) throw new Error("Patch text exceeds the 200 KB limit.");
    const {target}=relativeTarget(root,args.path);
    const previous=await fs.readFile(target,"utf8");
    const first=previous.indexOf(args.oldText);
    if(first < 0) throw new Error("Patch rejected: the exact original text was not found. Re-read the file and prepare a fresh patch.");
    if(previous.indexOf(args.oldText,first+args.oldText.length) >= 0) throw new Error("Patch rejected: the original text matches more than once. Include more surrounding context.");
    const updated=previous.slice(0,first)+args.newText+previous.slice(first+args.oldText.length);
    const preview=`File: ${args.path}\nOperation: exact text patch\nRemoved: ${args.oldText.length} characters\nInserted: ${args.newText.length} characters\n\nReplacement preview:\n${args.newText.slice(0,1200)}`;
    const approved=await requestApproval(event,{kind:"file",title:"Approve precise file patch",description:preview},signal);
    if(!approved) return `User rejected the patch to ${args.path}. Do not retry unless asked.`;
    const temp=`${target}.qwen-${crypto.randomBytes(5).toString("hex")}.tmp`;
    try { await fs.writeFile(temp,updated,"utf8"); await fs.rename(temp,target); }
    catch(error) { await fs.rm(temp,{force:true}).catch(()=>{}); throw error; }
    return JSON.stringify({success:true,path:args.path,removedCharacters:args.oldText.length,insertedCharacters:args.newText.length,totalCharacters:updated.length});
  }
  if (name === "run_command") {
    const allowed=new Set(["npm","npx","node","python","py","git","winget","where.exe"]);
    if(!allowed.has(args.executable) || !Array.isArray(args.args) || args.args.length>30 || args.args.some(x=>typeof x!=="string" || /[\r\n;&|<>`]/.test(x))) throw new Error("Command is not allowed. Use an approved executable and simple arguments.");
    const approved=await requestApproval(event,{kind:"command",title:"Approve terminal command",description:`Working directory: ${root}\nCommand: ${args.executable} ${args.args.join(" ")}`},signal);
    if(!approved) return "User rejected this command. Do not retry unless the user explicitly asks.";
    const {spawn}=require("node:child_process");
    const exe=process.platform==="win32" && ["npm","npx"].includes(args.executable) ? `${args.executable}.cmd` : args.executable;
    const child=spawn(exe,args.args,{cwd:root,windowsHide:true,shell:process.platform==="win32" && ["npm","npx"].includes(args.executable)});
    activeAgentProcesses.set(event.sender.id,child);
    const result=await new Promise(resolve=>{
      let stdout="",stderr="",settled=false;
      const finish=value=>{if(settled)return;settled=true;clearTimeout(timer);resolve(value);};
      const timer=setTimeout(()=>{child.kill();finish({exitCode:null,stdout,stderr,error:"Command timed out after 60 seconds."});},60000);
      child.stdout?.on("data",chunk=>{stdout=(stdout+chunk.toString()).slice(-12000);});
      child.stderr?.on("data",chunk=>{stderr=(stderr+chunk.toString()).slice(-12000);});
      child.on("error",error=>finish({exitCode:null,stdout,stderr,error:error.message}));
      child.on("close",code=>finish({exitCode:code,stdout,stderr}));
    });
    activeAgentProcesses.delete(event.sender.id);
    return JSON.stringify(result);
  }
  throw new Error(`Unknown tool: ${name}`);
}

ipcMain.on("agent:stop", event => {
  const controller=activeAgents.get(event.sender.id);
  if(controller) controller.abort();
  const child=activeAgentProcesses.get(event.sender.id);
  if(child) child.kill();
});
ipcMain.handle("agent:run", async (event, {model,rootPath,prompt,history=[]}) => {
  if(!model || !rootPath || typeof prompt!=="string" || !prompt.trim()) throw new Error("A model, open project, and task are required.");
  if(activeAgents.has(event.sender.id)) throw new Error("An agent task is already running in this window.");
  const root=path.resolve(rootPath); const st=await fs.stat(root); if(!st.isDirectory()) throw new Error("Project folder is unavailable.");
  const safeHistory=Array.isArray(history)?history.filter(m=>m&&(m.role==="user"||m.role==="assistant")&&typeof m.content==="string").slice(-12).map(m=>({role:m.role,content:m.content.slice(0,12000)})):[];
  const initialContext=await buildProjectContext(root);
  const messages=[
    {role:"system",content:`You are Qwen, an ACTION-ORIENTED local coding agent running on the user's Windows computer. You must perform tasks using tools when tools are needed. Do not respond with instructions about how the user could do the work when you can perform it yourself.

WORKSPACE: ${root}
OPERATING SYSTEM: Windows

CORE BEHAVIOR:
- Treat imperative requests such as "install Python", "create a project", "make a website", "add a feature", and "fix this" as requests to DO the work.
- For project questions, inspect relevant files before answering. Never guess project details.
- For coding tasks, inspect the workspace, plan the smallest coherent implementation, edit files, run relevant checks, inspect failures, fix them, and verify the outcome.
- Prefer apply_patch for changes to existing files. Use write_file for new files or complete rewrites only when appropriate.
- Before editing, inspect Git status and the relevant source files. Never overwrite unrelated user changes.
- Use project-relative paths only. Do not access files outside the selected workspace.
- For greetings and general knowledge questions, answer directly without tools.
- Keep the user informed with short factual status updates. Do not expose private chain-of-thought.

SOFTWARE INSTALLATION:
- Check whether software is already installed before installing it.
- Use a verified winget package ID and request approval for system-level installation.

COMMAND EXECUTION:
- Commands require user approval. Inspect their actual output and diagnose failures.
- Do not claim that a build, test, installation, or file change succeeded without tool evidence.

TOOL RULES:
- Available tools: get_project_context, list_files, read_file, search_files, create_directory, write_file, apply_patch, install_software, git_status, git_diff, run_command.
- A tool call is an action, not a final answer. Wait for the real result, then decide the next action.
- If a patch fails because its original text does not match, re-read the file and prepare a new patch. Do not blindly repeat it.
- Respect rejected approvals. Do not repeatedly request the same rejected action.
- Continue until the task is complete, blocked, cancelled, or the safety limit is reached.
- Report completed work, changed files, verification results, and remaining blockers honestly.`},
    {role:"system",content:`INITIAL PROJECT CONTEXT\n${initialContext}`},
    ...safeHistory,{role:"user",content:prompt}
  ];
  const controller=new AbortController(); activeAgents.set(event.sender.id,controller);
  const task=createTaskState({id:crypto.randomUUID(),prompt,model,workspace:root});
  const emit={
    status:(message,phase="working")=>event.sender.send("agent:status",{message,phase}),
    chunk:value=>event.sender.send("agent:chunk",value),
    tool:value=>event.sender.send("agent:tool",value),
    toolStatusText
  };
  try {
    const result=await runAgentRuntime({model,messages,tools:AGENT_TOOLS,signal:controller.signal,task,emit,executeTool:(name,args)=>runAgentTool(event,root,name,args,controller.signal)});
    event.sender.send("agent:status",{message:`Task ${result.status} · ${result.toolCalls} tool calls · ${result.iterations} iterations`,phase:result.status});
    return result;
  } catch(error) {
    if(error.name==="AbortError") {
      task.finish("cancelled");
      event.sender.send("agent:chunk","Task stopped. Approved changes already made remain in the project.");
      emit.status("Stopped by you","stopped");
      return {taskId:task.id,status:task.status,iterations:task.iteration,toolCalls:task.toolCalls};
    }
    task.finish("failed",error.message);
    throw error;
  } finally {
    activeAgents.delete(event.sender.id);
    activeAgentProcesses.delete(event.sender.id);
    event.sender.send("agent:done");
  }
});
function toolStatusText(name) {
  return ({get_project_context:"Building project context…",list_files:"Inspecting project structure…",read_file:"Reading relevant source files…",search_files:"Searching the codebase…",create_directory:"Creating project folder…",write_file:"Preparing a file change for approval…",apply_patch:"Preparing a precise code patch for approval…",install_software:"Checking software installation…",git_status:"Checking repository status…",git_diff:"Reviewing existing changes…",run_command:"Preparing a command for approval…"})[name]||`Using ${name}…`;
}

app.whenReady().then(createWindow);
app.on("window-all-closed",()=>{if(process.platform!=="darwin")app.quit();});
app.on("activate",()=>{if(BrowserWindow.getAllWindows().length===0)createWindow();});
