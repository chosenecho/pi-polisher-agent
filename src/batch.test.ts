import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxProvider, fauxAssistantMessage, fauxText, contentText } from "@earendil-works/pi-ai";
import fc from "fast-check";
import { runBatchCli, type BatchDependencies } from "./batch.js";
import { archiveDraft, parseVideoMarkdown, sha256Text, WorkspaceStore } from "./store.js";

async function batchFixture(t: test.TestContext) {
  const rootDir = await mkdtemp(join(tmpdir(), "batch-files-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const input = join(rootDir, "input"), db = join(rootDir, "state.db");
  const source = async (group: string, id: string, text = "原文") => {
    await mkdir(join(input, group), { recursive: true });
    await writeFile(join(input, group, `Title [${id}].txt`), text);
  };
  const deps: BatchDependencies = {
    rootDir,
    resolveModelConfig: async () => ({
      models: createModels(), model: fauxProvider({ provider: "faux" }).getModel(), thinkingLevel: "off",
    }),
  };
  const run = (...flags: string[]) => runBatchCli(["run", "--input", input, "--db", db, ...flags], deps);
  return { rootDir, source, deps, run, chunks: db + ".chunks" };
}

test("rejected drafts isolate groups, videos, parts, sources and versions", async t => {
  const { rootDir, source, deps, run } = await batchFixture(t);
  await source("a", "BV123_p1");
  await source("a", "BV123_p2");
  await source("a", "BV456");
  await source("b", "BV123_p1");
  const dir = join(rootDir, ".data/rejected");
  await mkdir(dir, { recursive: true });
  const legacy = join(dir, sha256Text("原文") + ".txt");
  await writeFile(legacy, "历史稿");
  let draft = "稿甲";
  deps.polishText = async () => ({ polishedText: draft, passed: false, chunks: [], attempts: 1 });
  const check = async (count: number) => {
    assert.equal(await run("--approved-only", "--concurrency", "4"), 1);
    assert.equal(await readFile(legacy, "utf8"), "历史稿");
    assert.equal((await readdir(dir)).length, count + 1);
  };
  await check(4);
  await check(4);
  draft = "稿乙";
  await check(8);
  await source("a", "BV456", "修订");
  await check(9);
  const contents = await Promise.all((await readdir(dir)).map(f => readFile(join(dir, f), "utf8")));
  assert.equal(contents.filter(s => s === "稿甲").length, 4);
  assert.equal(contents.filter(s => s === "稿乙").length, 5);
});

test("simultaneous identical atomic writes leave one complete file", async t => {
  const { rootDir } = await batchFixture(t);
  const path = join(rootDir, "draft.txt");
  await Promise.all(Array.from({ length: 16 }, () => archiveDraft(path, "完整稿")));
  await assert.rejects(archiveDraft(path, "不同内容"), /存档内容冲突/);
  assert.deepEqual(await readdir(rootDir), ["draft.txt"]);
  assert.equal(await readFile(path, "utf8"), "完整稿");
});

test("force without resume invalidates old progress even if generation fails", async t => {
  const { source, deps, run, chunks } = await batchFixture(t);
  await source("a", "BV123");
  let calls = 0;
  deps.polishText = async (_, opts) => {
    calls++;
    if (opts.checkpoint) await opts.checkpoint.save([]);
    throw Error("interrupted");
  };
  assert.equal(await run("--resume-chunks"), 1);
  assert.equal((await readdir(chunks)).length, 1);
  assert.equal(await run("--force"), 1);
  assert.equal(calls, 2);
  assert.deepEqual(await readdir(chunks), []);
});

test("failed forced cleanup blocks generation, post-publication cleanup only warns", async t => {
  const { source, deps, run, chunks } = await batchFixture(t);
  await source("a", "BV123");
  const path = join(chunks, sha256Text(JSON.stringify(["a", "BV123", 1])) + ".json");
  await mkdir(path, { recursive: true });
  let calls = 0;
  deps.polishText = async () => {
    calls++;
    return { polishedText: "稿", passed: true, chunks: [], attempts: 1 };
  };
  assert.equal(await run("--force"), 1);
  assert.equal(calls, 0);
  assert.equal(await run(), 0);
  assert.equal(calls, 1);
  assert.deepEqual(await readdir(path), []);
});

test("failed video index update preserves checkpoints until publication succeeds", async t => {
  const { source, deps, run, chunks } = await batchFixture(t);
  await source("a", "BV123");
  deps.polishText = async (_, opts) => {
    await opts.checkpoint?.save([]);
    return { polishedText: "稿", passed: true, chunks: [], attempts: 1 };
  };
  const update = t.mock.method(WorkspaceStore.prototype, "recomputeVideo", () => { throw Error("index failed"); });
  assert.equal(await run("--resume-chunks"), 1);
  assert.equal((await readdir(chunks)).length, 1);
  update.mock.restore();
  assert.equal(await run(), 0);
  assert.deepEqual(await readdir(chunks), []);
});

test("plain rerun clears only published checkpoints after Markdown succeeds", async t => {
  const { source, deps, run, chunks } = await batchFixture(t);
  await source("a", "BV123");
  await source("a", "BV456");
  deps.polishText = async (_, opts) => {
    if (opts.checkpoint) await opts.checkpoint.save([]);
    return { polishedText: "稿", passed: !opts.checkpoint, chunks: [], attempts: 1 };
  };
  assert.equal(await run("--approved-only", "--resume-chunks"), 1);
  assert.equal((await readdir(chunks)).length, 2);
  deps.writeFile = async () => { throw Error("interrupted"); };
  assert.equal(await run("--video-id", "BV123"), 1);
  assert.equal((await readdir(chunks)).length, 2);
  delete deps.writeFile;
  assert.equal(await run("--video-id", "BV123"), 0);
  assert.equal((await readdir(chunks)).length, 1);
  assert.equal(await run(), 0);
  assert.deepEqual(await readdir(chunks), []);
});

test("a failed long part resumes at the first missing chunk with approved context",async t=>{
  const rootDir=await mkdtemp(join(tmpdir(),"chunk-resume-"));
  t.after(()=>rm(rootDir,{recursive:true,force:true}));
  const input=join(rootDir,"input"),db=join(rootDir,"state.db");
  await mkdir(join(input,"one"),{recursive:true});
  await writeFile(join(input,"one","Title [BV123].txt"),"原文甲。原文乙。");
  const run=async (resume:boolean,flags:string[]=[],failFirst=false)=>{
    const faux=fauxProvider({provider:"faux"}),models=createModels();
    models.setProvider(faux.provider);
    const ok=()=>fauxAssistantMessage([fauxText('{"passed":true}')]);
    const prompts:string[]=[];
    const generate=(text:string)=>()=>fauxAssistantMessage([fauxText(text)]);
    const fail=()=>fauxAssistantMessage([],{stopReason:"error",errorMessage:"401"});
    faux.setResponses(failFirst?[fail]:resume?[generate("定稿乙"),ok]:[generate("定稿甲"),ok,fail]);
    const original=models.streamSimple.bind(models);
    models.streamSimple=(m,c,o)=>{
      prompts.push(contentText(c.messages.at(-1)!.content));
      return original(m,c,o);
    };
    const code=await runBatchCli(["run","--input",input,"--db",db,"--chunk-size","4","--resume-chunks",...flags],{
      rootDir,resolveModelConfig:async()=>({models,model:faux.getModel(),thinkingLevel:"off"}),
    });
    assert.equal(code,resume?0:1);
    assert.equal(prompts.length,failFirst?1:resume?2:3);
    assert.match(prompts[0],resume?/定稿甲[\s\S]*原文乙/:/原文甲/);
  };
  await run(false);
  await run(false,["--faithful"]);
  await run(false);
  await run(false,["--force"],true);
  assert.deepEqual(await readdir(db+".chunks"),[]);
  await run(false);
  await run(false,["--force"]);
  await run(false,["--max-attempts","2"]);
  await run(false);
  const [file]=await readdir(db+".chunks");
  await writeFile(join(db+".chunks",file),"{broken");
  await run(false);
  await run(true);
  assert.deepEqual(await readdir(db+".chunks"),[]);
  assert.equal((await readFile(join(rootDir,"output/one/Title [BV123].md"),"utf8")).trim(),"# Title\n\n定稿甲\n\n定稿乙");
});

test("automatic recovery ignores prior work on force but keeps new progress between retries",async t=>{
  const rootDir=await mkdtemp(join(tmpdir(),"batch-auto-"));
  t.after(()=>rm(rootDir,{recursive:true,force:true}));
  const input=join(rootDir,"input"), db=join(rootDir,"test.db");
  await mkdir(join(input,"group"),{recursive:true});
  await writeFile(join(input,"group","Title [BV123].txt"),"原文甲。原文乙。");
  const config={models:createModels(),model:fauxProvider({provider:"faux"}).getModel(),thinkingLevel:"off" as const};
  const prefixes:string[][]=[];
  const signals=new Set<AbortSignal>();
  const deps:BatchDependencies={
    rootDir,resolveModelConfig:async()=>config,
    polishText:async(_,opts)=>{
      const {prefix,save}=opts.checkpoint!;
      prefixes.push(prefix.map(c=>c.polishedText));
      if(opts.signal)signals.add(opts.signal);
      if(prefixes.length<3){
        await save([{chunkIndex:1,originalText:"原文甲。",polishedText:opts.signal?"新稿":"旧稿",
          review:{passed:true,summary:"通过",issues:[],suggestions:[]},attempts:1,passed:true}]);
        throw Error("润色输出被截断 (length)。");
      }
      return {passed:true,attempts:1,chunks:prefix,polishedText:"新稿\\n\\n乙"};
    },
  };
  const args=["run","--input",input,"--db",db,"--chunk-size","4","--faithful"];
  assert.equal(await runBatchCli([...args,"--resume-chunks"],deps),1);
  assert.equal(await runBatchCli([...args,"--force","--recover"],deps),0);
  assert.deepEqual(prefixes,[[],[],["新稿"]]);
  assert.equal(signals.size,1);
  assert.deepEqual(await readdir(db+".chunks"),[]);
  assert.equal(await runBatchCli([...args,"--recover"],deps),0);
  assert.equal(prefixes.length,3);
});

test("batch recovers from interrupted file replacement, corruption and rejected edits",async t=>{
  const rootDir=await mkdtemp(join(tmpdir(),"batch-test-"));
  t.after(()=>rm(rootDir,{recursive:true,force:true}));
  const input=join(rootDir,"input"), db=join(rootDir,"state.db");
  const source=(i:number)=>join(input,"one","2024-01-01 - A.B p"+i+" [BV123_p"+i+"].txt");
  const output=join(rootDir,"output","one","2024-01-01 - A.B [BV123].md");
  await mkdir(join(input,"one"),{recursive:true});
  const calls:string[]=[];
  const deps:BatchDependencies={
    rootDir,
    resolveModelConfig:async()=>({models:createModels(),model:fauxProvider({provider:"faux"}).getModel(),thinkingLevel:"off"}),
    polishText:async text=>{
      calls.push(text);
      return {polishedText:"稿"+text,passed:text!=="拒绝",chunks:[],attempts:1};
    }
  };
  const run=async (...opts:string[])=>{
    calls.length=0;
    return runBatchCli(["run","--input",input,"--db",db,...opts],deps);
  };
  await writeFile(source(2),"乙");
  await writeFile(source(1),"甲");
  assert.equal(await run("--dry-run"),0);
  assert.deepEqual(calls,[]);
  assert.equal(await run(),0);
  assert.deepEqual(calls,["甲","乙"]);
  assert.equal(await run(),0);
  assert.deepEqual(calls,[]);
  let revision=0;
  await fc.assert(fc.asyncProperty(fc.integer({min:1,max:2}),fc.integer({min:1,max:3}),fc.nat(),
    async (part, interruptions, value)=>{
      const previous=await readFile(output,"utf8");
      const text=`修订${++revision}：${value}`;
      await writeFile(source(part),text);
      deps.writeFile=async()=>{throw Error("simulated interruption");};
      try {
        for(let i=0;i<interruptions;i++){
          assert.equal(await run(),1);
          assert.equal(await readFile(output,"utf8"),previous);
          const interrupted = new WorkspaceStore(db);
          try { assert.equal(interrupted.getVideo("one","BV123")?.status,"pending"); }
          finally { interrupted.close(); }
        }
      } finally { delete deps.writeFile; }
      assert.equal(await run(),0);
      assert.deepEqual(calls,[text]);
      const md=await readFile(output,"utf8");
      const expected=parseVideoMarkdown(previous).parts.map(p=>p.body);
      expected[part-1]="稿"+text;
      assert.deepEqual(parseVideoMarkdown(md).parts.map(p=>p.body),expected);
      assert.equal(await run(),0);
      assert.deepEqual(calls,[]);
    }),{seed:20261212,numRuns:8,examples:[[1,1,0],[2,3,1]]});
  await writeFile(source(1),"新");
  await writeFile(source(2),"乙");
  assert.equal(await run(),0);
  const good=await readFile(output,"utf8");
  await writeFile(output,good.replace("稿乙","坏"));
  assert.equal(await run(),0);
  assert.deepEqual(calls,["乙"]);
  assert.equal(await readFile(output,"utf8"),good);
  await writeFile(source(1),"拒绝");
  assert.equal(await run("--approved-only"),1);
  const [draft] = await readdir(join(rootDir, ".data/rejected"));
  assert.match(draft, /^one-BV123-P1-[a-f0-9]{64}\.txt$/);
  assert.equal(await readFile(join(rootDir,".data/rejected",draft),"utf8"),"稿拒绝");
  assert.deepEqual(parseVideoMarkdown(await readFile(output,"utf8")).parts.map(p=>p.body),["稿乙"]);
  const store=new WorkspaceStore(db);
  try { assert.equal(store.getVideo("one","BV123")?.status,"partial"); }
  finally {store.close();}
  assert.equal(await run(),1);
  assert.match(await readFile(output,"utf8"),/稿拒绝/);
  await writeFile(source(1),"新");
  assert.equal(await run(),0);
  assert.equal(await readFile(output,"utf8"),good);
});

test("randomized part updates remain isolated by group and aggregate to the reference state",()=>{
  fc.assert(fc.property(fc.array(fc.record({sourceGroup:fc.constantFrom("a","b"),partIndex:fc.integer({min:1,max:4}),
    status:fc.constantFrom("completed","failed","pending")}),{minLength:1,maxLength:25}),actions=>{
    const db=new WorkspaceStore(":memory:");
    const state=new Map<string,string>();
    try {
      for(const {sourceGroup,partIndex,status} of actions){
        const videoId="BV123";
        db.upsertVideoMetadata({sourceGroup,videoId,title:"标题",publishDate:null});
        db.upsertPart({sourceGroup,videoId,partIndex,status,sourceVideoId:videoId,partTitle:null,sourceFile:"a",sourceSha256:"hash",inputChars:1});
        state.set(sourceGroup+partIndex,status);
        const v=db.recomputeVideo(sourceGroup,videoId,{outputPath:null,outputSha256:null,outputChars:0});
        const group=[...state].filter(([key])=>key.startsWith(sourceGroup)).map(([,s])=>s);
        assert.equal(v.partCount,group.length);
        assert.equal(v.status,group.every(s=>s==="completed")?"completed":group.includes("completed")?"partial":group.includes("failed")?"failed":"pending");
        assert.equal(db.getSummary().totalParts,state.size);
      }
    } finally {db.close();}
  }),{seed:20261212,numRuns:30});
});

test("concurrent videos, same IDs across groups and unsorted parts produce identical files",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"batch-order-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const input=join(dir,"input");
  for (const group of ["left","right"]) {
    await mkdir(join(input,group),{recursive:true});
    for(const n of [10,2,1])await writeFile(join(input,group,`Title [BV123_p${n}].txt`),group+n);
  }
  const run=async (concurrency:number)=>{
    const rootDir=join(dir,String(concurrency));
    const db=join(rootDir,"state.db");
    const code=await runBatchCli(["--input",input,"--db",db,"--concurrency",String(concurrency)],{
      rootDir,
      resolveModelConfig:async()=>({models:createModels(),model:fauxProvider({provider:"faux"}).getModel(),thinkingLevel:"off"}),
      polishText:async text=>{
        if(text.startsWith("left")) await new Promise(resolve=>setTimeout(resolve,5));
        return {polishedText:text,passed:true,chunks:[],attempts:1};
      },
    });
    assert.equal(code,0);
    const store=new WorkspaceStore(db);
    try {
      return await Promise.all(["left","right"].map(async group=>{
        const row=store.getVideo(group,"BV123")!;
        const md=await readFile(join(rootDir,row.outputPath!),"utf8");
        assert.equal(row.outputSha256,sha256Text(md));
        assert.deepEqual(parseVideoMarkdown(md).parts.map(p=>p.body),[1,2,10].map(i=>group+i));
        return md;
      }));
    } finally {store.close();}
  };
  assert.deepEqual(await run(1),await run(4));
});
