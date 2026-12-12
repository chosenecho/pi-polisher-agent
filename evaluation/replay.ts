import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import ts from "typescript";
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall, contentText } from "@earendil-works/pi-ai";
import { polishText, type PolishLoopEvent } from "../src/workflow.js";
import { normalizeBodyText } from "../src/store.js";

const root=".data/replay";
function original(name:string) {
  return execFileSync("git",["show","2041c1b:src/"+name],{encoding:"utf8"});
}
function counts(base:boolean) {
  let lines=0, branches=0, prompts=0;
  const files=base ? execFileSync("git",["ls-tree","--name-only","2041c1b:src"],{encoding:"utf8"}).trim().split("\n") : readdirSync("src");
  for (const name of files.filter(n=>n.endsWith(".ts")&&!n.endsWith(".test.ts"))) {
    const code=base?original(name):readFileSync("src/"+name,"utf8");
    const source=ts.createSourceFile(name,code,ts.ScriptTarget.Latest);
    const active=new Set<number>();
    function visit(node:ts.Node){
      if(ts.isIfStatement(node)||ts.isConditionalExpression(node)||ts.isCaseClause(node)||
        ts.isIterationStatement(node,false)||ts.isCatchClause(node)) branches++;
      for(const child of node.getChildren(source)) {
        if(child.getChildCount(source)) visit(child);
        else if(child.kind!==ts.SyntaxKind.EndOfFileToken) {
          const a=source.getLineAndCharacterOfPosition(child.getStart(source)).line;
          const b=source.getLineAndCharacterOfPosition(child.end).line;
          for(let i=a;i<=b;i++) if(rows[i].trim())active.add(i);
        }
      }
    }
    const rows=code.split("\n");
    visit(source);
    lines+=active.size;
    if(name==="prompts.ts") prompts=active.size;
  }
  return {lines,branches,prompts};
}
mkdirSync(root+"/base",{recursive:true});
for(const n of ["workflow","reviewer","prompts","retry","chunker"])writeFileSync(root+"/base/"+n+".ts",original(n+".ts"));
const base=(await import(pathToFileURL(resolve(root+"/base/workflow.ts")).href)).polishText as typeof polishText;
const review=(passed:boolean)=>fauxAssistantMessage([fauxToolCall("submit_review",{passed,summary:"结论"})]);
const draft=(s:string)=>fauxAssistantMessage([fauxText(s)]);
const truncated=()=>fauxAssistantMessage([fauxText("前文已经写到这里")],{stopReason:"length"});
const cases=[
  [draft("正文"),review(true)],
  [draft("原稿"),review(false),draft("修订"),review(true)],
  [draft("原稿"),review(false),draft("修订"),review(false)],
  [truncated(),draft("已经写到这里下文"),draft('{"passed":true}')],
  [draft("正文"),truncated(),draft("无法解析"),review(true)],
  [draft("正文"),draft('{"passed":false}'),draft("二稿"),review(true)],
];
function sourcesForReplay(): string[] {
  if (!process.argv.includes("--archive")) return [
    "The means of production are here. 生产资料在这里。",
    "嗯，那个，三杠二杠二杠三。",
    "他说的不是这个。不是这个。",
    "甲、乙、丙。还有下文。",
    "A & B <example> 需要保留。",
    "去年，不对，是前年。",
  ];
  const corpus=JSON.parse(readFileSync(".data/eval/corpus.json","utf8"));
  const video=corpus.videos[corpus.splits.dev[0]];
  return video.parts.map((p:{path:string})=>normalizeBodyText(readFileSync(resolve(corpus.raw,p.path),"utf8")));
}
const sources=sourcesForReplay();
async function replay(fn:typeof polishText) {
  const started=performance.now();
  const records=[];
  for(const [i,text] of sources.entries()){
    const faux=fauxProvider({provider:"faux"});
    const models=createModels();
    models.setProvider(faux.provider);
    const events:PolishLoopEvent[]=[], prompts:string[]=[];
    faux.setResponses(cases[i%cases.length].map(msg=>ctx=>{
      prompts.push(contentText(ctx.messages.at(-1)!.content));
      return structuredClone(msg);
    }));
    const result=await fn(text,{models,model:faux.getModel(),chunkSize:0,maxAttempts:2,onLoopEvent:e=>events.push(e)});
    records.push({result,events,prompts});
  }
  return {ms:performance.now()-started,records};
}
const times=[];
for(let i=0;i<4;i++){
  const a=await replay(i%2?base:polishText),b=await replay(i%2?polishText:base);
  const [before,after]=i%2?[a,b]:[b,a];
  for(const [j,r] of before.records.entries()){
    assert.deepEqual(after.records[j].result,r.result);
    assert.deepEqual(after.records[j].events,r.events);
    // Compare material after decoding the candidate's delimiter protection once.
    assert.deepEqual(after.records[j].prompts.map(s=>s.replaceAll("&lt;","<").replaceAll("&gt;",">").replaceAll("&amp;","&")),r.prompts);
  }
  if(i)times.push({baseline:before.ms,candidate:after.ms});
}
const report={typescript:ts.version,baseline:counts(true),candidate:counts(false),parts:sources.length,times};
writeFileSync(root+"/replay.json",JSON.stringify(report,null,2));
console.log(report);
