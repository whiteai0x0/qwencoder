/// <reference types="vite/client" />
interface ProjectInfo { name:string; path:string }
interface ProjectEntry { name:string; path:string; type:"file"|"directory" }
interface Window { ideAPI?: {
 openProject:()=>Promise<ProjectInfo|null>; listFiles:(path:string)=>Promise<ProjectEntry[]>;
 readFile:(root:string,file:string)=>Promise<string>; writeFile:(root:string,file:string,content:string)=>Promise<boolean>;
 createEntry:(root:string,file:string,kind:"file"|"directory")=>Promise<boolean>;
 terminalStart:(cwd:string)=>Promise<boolean>; terminalInput:(text:string)=>void; terminalStop:()=>Promise<boolean>;
 onTerminalData:(cb:(data:string)=>void)=>()=>void;
 agentRun:(payload:{model:string;rootPath:string;prompt:string;history?:{role:"user"|"assistant";content:string}[]})=>Promise<boolean>; agentStop:()=>void;
 onAgentStatus:(cb:(data:{message:string;phase:string})=>void)=>()=>void;
 respondApproval:(id:string,approved:boolean)=>void;
 onApprovalRequest:(cb:(data:{id:string;kind:string;title:string;description:string})=>void)=>()=>void;
 gitStatus:(root:string)=>Promise<{status:string;branch:string}>; gitDiff:(root:string)=>Promise<{diff:string;stderr:string}>;
 onAgentChunk:(cb:(data:string)=>void)=>()=>void; onAgentTool:(cb:(data:{name:string;args:unknown;status:string;output?:string})=>void)=>()=>void; onAgentDone:(cb:()=>void)=>()=>void;
 ollamaModels:()=>Promise<string[]>; ollamaChat:(payload:{model:string;messages:{role:string;content:string}[]})=>Promise<boolean>;
 onOllamaChunk:(cb:(data:string)=>void)=>()=>void; onOllamaDone:(cb:()=>void)=>()=>void;
}}
