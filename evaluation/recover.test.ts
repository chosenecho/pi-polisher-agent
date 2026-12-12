import assert from "node:assert/strict";
import { mkdtemp,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import fc from "fast-check";
import { recoverPart } from "../src/recovery.js";
import type { ChunkPolishResult } from "../src/workflow.js";

const chunk=(index:number):ChunkPolishResult=>({
  chunkIndex:index,originalText:String(index),polishedText:"稿"+index,attempts:1,passed:true,
  review:{passed:true,summary:"通过",issues:[],suggestions:[]}
});
test("recovery keeps every approved chunk once and counts each restart",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"eval-resume-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,"progress.json");
  await fc.assert(fc.asyncProperty(fc.integer({min:1,max:12}),fc.integer({min:1,max:2}),fc.uuid(),async (n,failures,key)=>{
    const log:number[]=[];
    const result=await recoverPart(path,key,new AbortController().signal,async (progress,round)=>{
      assert.equal(progress.prefix.length,(round-1)*n);
      const chunks=progress.prefix.concat(Array.from({length:n},(_,i)=>chunk(progress.prefix.length+i+1)));
      await progress.save(chunks);
      if(round<=failures)throw Error("润色输出被截断 (length)。");
      return {passed:true,polishedText:chunks.map(x=>x.polishedText).join("\n\n"),attempts:chunks.length,chunks};
    },e=>log.push(e.approved));
    assert.deepEqual(log,failures===1?[n]:[n,n*2]);
    assert.deepEqual(result.chunks,Array.from({length:(failures+1)*n},(_,i)=>chunk(i+1)));
  }),{seed:20261212,numRuns:20});
});
test("transport restarts are bounded and never override a rejection, cancellation or bad key",async()=>{
  for(const [message,expected] of [["Upstream request failed",3],["401 unauthorized",1],["cancel",1],["reject",1]] as const){
    const controller=new AbortController();
    let calls=0;
    const run=recoverPart(join(tmpdir(),"unused-"+crypto.randomUUID()),"key",controller.signal,async()=>{
      calls++;
      if(message==="cancel")controller.abort();
      if(message==="reject")return {passed:false,polishedText:"待核",attempts:3,chunks:[]};
      throw Error(message==="cancel"?"502":message);
    },()=>{});
    if(message==="reject")assert.equal((await run).passed,false);
    else await assert.rejects(run);
    assert.equal(calls,expected);
  }
});
