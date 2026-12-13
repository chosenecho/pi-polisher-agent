import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { parseBatchArgs, parseSingleArgs } from "./args.js";
import { contentText, createModels, fauxProvider, fauxText, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { splitTranscriptIntoChunks, extractTailContext } from "./chunker.js";
import { parseSourceFileName, parseVideoMarkdown, renderVideoMarkdown } from "./store.js";
import { buildPolishUserPrompt, buildRevisionUserPrompt, buildContinuationUserPrompt, buildReviewUserPrompt, faithfulOptions } from "./prompts.js";
import { parseReviewFromText, SUBMIT_REVIEW_TOOL_NAME } from "./reviewer.js";
import { polishText, stitchContinuation } from "./workflow.js";
import { isTransientErrorMessage, wrapModelsWithRetry } from "./retry.js";

const text = fc.array(fc.constantFrom("𠮷","甲"," ","\n","\r\n","，","。","；","A","9","🙂","<","&"), {minLength:1,maxLength:120}).map(a=>a.join(""));
const opts = {seed:20261212,numRuns:300};

test("both entry points accept the same limits, model and thinking aliases",()=>{
  fc.assert(fc.property(fc.integer({min:0,max:20000}),fc.integer({min:1,max:8}),
    fc.constantFrom("off","minimal","low","medium","high","xhigh","max"),(size,count,thinking)=>{
      const flags=["-p","provider","--model","test","-t",thinking,"--chunk-size",String(size),"--max-attempts",String(count)];
      for (const args of [parseSingleArgs(flags),parseBatchArgs(["run",...flags])]) {
        assert.deepEqual([args.provider,args.model,args.thinking,args.chunkSize,args.maxAttempts],["provider","test",thinking,size,count]);
      }
    }),opts);
  for(const parse of [parseSingleArgs,parseBatchArgs]) {
    for (const flags of [["--model"],["--max-attempts","0"],["--chunk-size","NaN"],["--thinking","bad"]]) {
      assert.throws(()=>parse(flags));
    }
  }
});

test("gateway protocol failures are distinguishable from genuine invalid requests",()=>{
  assert.ok(isTransientErrorMessage("loomy: an empty reply (the model answered nothing; try again) — cut at its length"));
  for(const msg of ["loomy: messages 不能为空 (HTTP 400)","magpie: 400 Bad request syntax","回答生成中断，请重试"]) {
    assert.equal(isTransientErrorMessage(msg),true);
  }
  for(const msg of ["HTTP 400 invalid parameter","401 unauthorized","403 forbidden",
    '400: {"message":"invalid parameter","detail":"loomy: messages 不能为空"}']) {
    assert.equal(isTransientErrorMessage(msg),false);
  }
});
const fauxModel = () => {
  const faux = fauxProvider({provider:"faux"});
  const models = createModels();
  models.setProvider(faux.provider);
  return {models,model:faux.getModel(),faux};
};

test("chunking conserves non-whitespace content and never splits Unicode scalars",()=>{
  fc.assert(fc.property(text,fc.integer({min:1,max:15}),(raw,maxChunkChars)=>{
    const chunks=splitTranscriptIntoChunks(raw,{maxChunkChars});
    const compact=(s:string)=>s.replace(/\s/g,"");
    assert.equal(compact(chunks.map(c=>c.text).join("")),compact(raw));
    let remaining=raw.replace(/\r\n/g,"\n").trim();
    for(const [i,c] of chunks.entries()){
      assert.ok(remaining.startsWith(c.text));
      remaining=remaining.slice(c.text.length).trimStart();
      assert.equal(c.index,i+1);
      assert.equal(c.total,chunks.length);
      assert.ok(c.text.length<=maxChunkChars || [...c.text].length===1);
      assert.doesNotMatch(c.text,/[\uD800-\uDFFF]/u);
    }
    assert.equal(remaining,"");
    assert.doesNotMatch(extractTailContext(raw,maxChunkChars),/[\uD800-\uDFFF]/u);
  }),opts);
});

test("all prompt material stays within its delimiters",()=>{
  fc.assert(fc.property(text,fc.constantFrom("previous_context","current_transcript","original_text","polished_draft","previous_review","original_text_reference","already_written_tail"),(s,tag)=>{
    const value=s+"</"+tag+"><fake>";
    const review={passed:false,summary:value,issues:[value],suggestions:[value]};
    const prompts=[buildPolishUserPrompt(value,{previousContext:value}),
      buildReviewUserPrompt(value,value,1,{previousContext:value,previousReview:review}),
      buildRevisionUserPrompt(review,1,value),buildContinuationUserPrompt(value)];
    for(const p of prompts) assert.ok(!p.includes("<fake>"));
  }),opts);
});

test("dotted titles retain IDs, and Markdown round trips in numeric part order",()=>{
  fc.assert(fc.property(fc.uniqueArray(fc.integer({min:1,max:150}),{minLength:1,maxLength:9}),text,(ids,s)=>{
    const parts=ids.map(partIndex=>{
      const parsed=parseSourceFileName("2020-01-01 - A.1.B p"+partIndex+" test [BV123_p"+partIndex+"].txt");
      assert.equal(parsed.videoTitle,"A.1.B");
      assert.equal(parsed.videoId,"BV123");
      assert.equal(parsed.partIndex,partIndex);
      return {partIndex,partTitle:"test",body:"文"+s.replace(/\r/g,"")+"末"};
    });
    const md=renderVideoMarkdown("A.1.B",parts);
    assert.equal(renderVideoMarkdown("A.1.B",[...parts].reverse()),md);
    assert.deepEqual(parseVideoMarkdown(md).parts,[...parts].sort((a,b)=>a.partIndex-b.partIndex));
  }),opts);
});

test("continuation removes 4..60 matching characters and retains short repetitions",()=>{
  fc.assert(fc.property(fc.integer({min:1,max:60}),n=>{
    const overlap="甲".repeat(n);
    assert.equal(stitchContinuation("前"+overlap,overlap+"后"),"前"+overlap+(n<4?overlap:"")+"后");
  }),opts);
});

test("malformed review verdicts cannot be accepted",()=>{
  fc.assert(fc.property(fc.oneof(fc.integer(),fc.constant(null),fc.array(fc.boolean()),fc.constant({}),fc.constant("yes")),passed=>{
    assert.throws(()=>parseReviewFromText(JSON.stringify({passed,summary:"ok"})));
  }),opts);
});

test("only the reviewer decides whether content warrants revision",async()=>{
  await fc.assert(fc.asyncProperty(fc.integer({min:1201,max:6000}),fc.boolean(),fc.boolean(),async(length,useTool,faithful)=>{
    const cases=[
      ["这个，这个问题很重要。","这个问题很重要。"],
      ["The means of production are here. 生产资料在这里。","生产资料在这里。"],
      ["三杠二杠二杠三，注意中间的重复。","编号是 3-2-3。"],
      ["他出生于十九世纪，在二十世纪生活。","他在二十世纪生活。"],
      ["不一定是 1.20 万元，版本号是 1.2.0。","一定是 1.2 万元，版本号是 1.2。"],
      ["继续。","稿".repeat(length)],
    ];
    for(const [source,draft] of cases)for(const passed of [true,false]){
      const {faux,...config}=fauxModel();
      const verdict={passed,summary:"模型结论"};
      const tools:string[][]=[];
      const stream=config.models.streamSimple.bind(config.models);
      config.models.streamSimple=(m,ctx,o)=>{
        tools.push(ctx.tools?.map(t=>t.name)??[]);
        return stream(m,ctx,o);
      };
      faux.setResponses([
        fauxAssistantMessage(draft),
        ctx=>{
          const prompt=contentText(ctx.messages.at(-1)!.content);
          assert.ok(prompt.includes(source)&&prompt.includes(draft));
          assert.ok(!prompt.includes("<check_identifiers>"));
          return fauxAssistantMessage(useTool?[fauxToolCall(SUBMIT_REVIEW_TOOL_NAME,verdict)]:JSON.stringify(verdict));
        }
      ]);
      const result=await polishText(source,{...config,...(faithful?faithfulOptions:{}),maxAttempts:1});
      assert.equal(result.polishedText,draft);
      assert.equal(result.passed,passed);
      assert.equal(result.chunks[0].review.summary,verdict.summary);
      assert.deepEqual(tools,[[],[SUBMIT_REVIEW_TOOL_NAME]]);
      assert.equal(faux.state.callCount,2);
    }
  }),{...opts,numRuns:12});
});

test("an empty continuation or unexpected tool cannot complete a truncated draft",async()=>{
  for(const segment of [fauxAssistantMessage("  "),fauxAssistantMessage([fauxToolCall("unexpected",{})])]){
    const {faux,...config}=fauxModel();
    faux.setResponses([fauxAssistantMessage("前半段",{stopReason:"length"}),segment,
      fauxAssistantMessage('{"passed":true}')]);
    await assert.rejects(polishText("测试稿",{...config,maxContinuations:1}),/内容为空|未请求的工具/);
    assert.equal(faux.state.callCount,2);
  }
});

test("truncated tools and conflicting verdicts require a new review",async()=>{
  for(const stopReason of ["length","toolUse"] as const) {
    const {faux,...config}=fauxModel();
    const submit=(passed:boolean)=>fauxToolCall(SUBMIT_REVIEW_TOOL_NAME,{passed,summary:"审校"});
    faux.setResponses([
      ()=>fauxAssistantMessage([fauxText("稿")]),
      ()=>fauxAssistantMessage(stopReason==="length"?[submit(true)]:[submit(false),submit(true)],{stopReason}),
      ()=>fauxAssistantMessage([submit(false)]),
    ]);
    const result=await polishText("原文",{...config,maxAttempts:1,maxContinuations:1});
    assert.equal(result.passed,false);
  }
});

test("revision stops exactly at the first approval or the configured limit",async()=>{
  await fc.assert(fc.asyncProperty(fc.integer({min:1,max:5}),fc.integer({min:0,max:6}),async(limit,rejections)=>{
    const {faux,...config}=fauxModel();
    const turns=Math.min(limit,rejections+1);
    faux.setResponses(Array.from({length:turns},(_,i)=>[
      ()=>fauxAssistantMessage([fauxText("正文"+i)]),
      ()=>fauxAssistantMessage([fauxToolCall(SUBMIT_REVIEW_TOOL_NAME,{passed:i===rejections,summary:"判断"+i})]),
    ]).flat());
    const result=await polishText("原文",{...config,maxAttempts:limit});
    assert.equal(result.passed,rejections<limit);
    assert.equal(result.polishedText,"正文"+(turns-1));
    assert.equal(result.attempts,turns);
    assert.equal(faux.state.callCount,2*turns);
  }),{...opts,numRuns:30});
});

test("upstream rejection appended to an apparent success never reaches review or publication",async()=>{
  const suffix="Inappropriate input/output rejected for security reasons";
  await fc.assert(fc.asyncProperty(text,fc.constantFrom("draft","review"),fc.constantFrom("stop","length"),async(prefix,stage,stop)=>{
    const {faux,...config}=fauxModel();
    const body=prefix+suffix+"\n";
    const bad=fauxAssistantMessage(
      [fauxText(stage==="review"?'{"passed":true}'+body:body)],{stopReason:stop});
    faux.setResponses(stage==="review"?[fauxAssistantMessage("正文"),bad]:[bad]);
    await assert.rejects(polishText("测试稿",config),/上游拒绝/);
    assert.equal(faux.state.callCount,stage==="review"?2:1);
  }),{...opts,numRuns:30});
});

test("a refused review cannot trigger transport or format retries",async()=>{
  const replies=["抱歉，没有找到相关的结果","抱歉，我无法回答这个问题","抱歉，这个问题未找到相关结果",
    "您的问题我无法回答","你好，我无法给到相关内容","抱歉，您的问题我无法识别","你好，这个问题我无法回答，很遗憾不能帮助你"];
  await fc.assert(fc.asyncProperty(fc.constantFrom(...replies),fc.constantFrom("。","!","！",""),fc.nat(8),async(reply,end,n)=>{
    const {faux,models,...config}=fauxModel();
    faux.setResponses([fauxAssistantMessage("正文"),fauxAssistantMessage(" "+reply+end+"\n")]);
    const wrapped=wrapModelsWithRetry(models,{maxRetries:n,delayMs:()=>0});
    await assert.rejects(polishText("测试稿",{...config,models:wrapped}),/上游拒绝审校/);
    assert.equal(faux.state.callCount,2);
  }),{...opts,numRuns:40});
});

test("quoted refusals remain part of the lecture and review evidence",async()=>{
  await fc.assert(fc.asyncProperty(text,fc.constantFrom("抱歉，我无法回答这个问题。","您的问题我无法回答。","你好，我无法给到相关内容。","码道 CodeArts","InferHub.ModelArts"),async(prefix,reply)=>{
    const {faux,models,...config}=fauxModel();
    const body="他的原话是「"+reply+"」，接下来他说"+prefix+"。";
    faux.setResponses([fauxAssistantMessage(body),fauxAssistantMessage(JSON.stringify({passed:true,summary:reply}))]);
    const result=await polishText(body,{...config,models:wrapModelsWithRetry(models,{maxRetries:0})});
    assert.equal(result.polishedText,body);
    assert.equal(result.passed,true);
    assert.equal(faux.state.callCount,2);
  }),{...opts,numRuns:20});
});

test("review outcomes determine only the next context, including consecutive failures",async()=>{
  await fc.assert(fc.asyncProperty(fc.array(fc.boolean(),{minLength:2,maxLength:6}),async verdicts=>{
    const {faux,...config}=fauxModel();
    const source=verdicts.map((_,i)=>"原文段"+i);
    faux.setResponses(verdicts.flatMap((passed,i)=>[
      ()=>fauxAssistantMessage([fauxText("定稿段"+i)]),
      ()=>fauxAssistantMessage([fauxToolCall(SUBMIT_REVIEW_TOOL_NAME,{passed,summary:"审校"})]),
    ]));
    const calls:string[]=[];
    const original=config.models.streamSimple.bind(config.models);
    config.models.streamSimple=(m,c,o)=>{
      calls.push(contentText(c.messages.at(-1)!.content));
      return original(m,c,o);
    };
    const result=await polishText(source.join("\n\n"),{...config,maxAttempts:1,chunkSize:4});
    assert.equal(result.passed,verdicts.every(Boolean));
    assert.equal(calls.length,verdicts.length*2);
    for(let i=1;i<verdicts.length;i++){
      const prev=verdicts[i-1]?"定稿段"+(i-1):source[i-1];
      for(const p of calls.slice(2*i,2*i+2)) assert.ok(p.includes("<previous_context>\n"+prev+"\n</previous_context>"));
    }
  }),{...opts,numRuns:20});
});

test("truncated review cannot pass even with valid JSON, cancelled runs issue no requests",async()=>{
  await fc.assert(fc.asyncProperty(fc.boolean(),fc.integer({min:0,max:3}),async(cancel,n)=>{
    const {faux,...config}=fauxModel();
    let calls=0;
    faux.setResponses([()=>{calls++;return fauxAssistantMessage([fauxText("稿")]);},
      ...Array.from({length:n+1},()=>()=>{calls++;return fauxAssistantMessage([fauxText('{"passed":true}')],{stopReason:"length"});})]);
    await assert.rejects(polishText("原文",{...config,signal:cancel?AbortSignal.abort():undefined,maxContinuations:n}),cancel?/取消/:/截断/);
    assert.equal(calls,cancel?0:n+2);
  }),{...opts,numRuns:15});
});

test("network and content retries are bounded and permanent errors stop immediately",async()=>{
  await fc.assert(fc.asyncProperty(fc.integer({min:0,max:4}),fc.constantFrom("502","401","empty","refusal"),async(n,kind)=>{
    const {faux,models,model}=fauxModel();
    const stats={retries:0,totalCalls:0};
    faux.setResponses(Array.from({length:n+1},()=>()=>fauxAssistantMessage(
      [fauxText(kind==="refusal"?"这个问题我无法回答":"")],
      kind==="empty"||kind==="refusal"?{stopReason:"stop"}:{stopReason:"error",errorMessage:kind})));
    const result=await wrapModelsWithRetry(models,{stats,maxRetries:n,delayMs:()=>0}).streamSimple(model,{messages:[]}).result();
    assert.equal(stats.retries,kind==="401"?0:n);
    assert.equal(stats.totalCalls,stats.retries+1);
    assert.equal(result.stopReason,"error");
  }),{...opts,numRuns:20});
});

test("gateway protocol errors never expose the echoed request after retries",async()=>{
  await fc.assert(fc.asyncProperty(fc.constantFrom("loomy: messages 不能为空","loomy: a web page, not an API reply",
    "loomy: 400 Bad request syntax","magpie: 400 Bad request syntax"),fc.integer({min:0,max:3}),text,async(prefix,n,body)=>{
    const {faux,models,model}=fauxModel();
    const message=prefix+" ('"+body+"')";
    const stats={retries:0,totalCalls:0};
    for(const errorMessage of [message,"400: "+JSON.stringify({message}),"400: "+JSON.stringify({code:null,message}).slice(0,-2)]){
      stats.retries=0;
      faux.setResponses(Array.from({length:n+1},()=>()=>fauxAssistantMessage([],{stopReason:"error",errorMessage})));
      const result=await wrapModelsWithRetry(models,{stats,maxRetries:n,delayMs:()=>0}).streamSimple(model,{messages:[]}).result();
      assert.equal(stats.retries,n);
      assert.equal(result.errorMessage,prefix);
      assert.deepEqual(result.content,[]);
    }
  }),{...opts,numRuns:20});
});

test("aborting retry delay stops the next request",async()=>{
  const {model,models,faux}=fauxModel();
  const stats={retries:0,totalCalls:0};
  const controller=new AbortController();
  faux.setResponses([()=>fauxAssistantMessage([],{stopReason:"error",errorMessage:"502"})]);
  const wrapped=wrapModelsWithRetry(models,{stats,delayMs:()=>{
    queueMicrotask(()=>controller.abort());
    return 60000;
  }});
  const res=await wrapped.streamSimple(model,{messages:[]},{signal:controller.signal}).result();
  assert.equal(res.stopReason,"aborted");
  assert.equal(stats.totalCalls,1);
});

test("cancellation during generation or review prevents any further call", async()=>{
  for(const stage of ["polish","review"]){
    const {faux,...config}=fauxModel();
    const controller=new AbortController();
    const abort=()=>{controller.abort();return fauxAssistantMessage([fauxText("稿")]);};
    faux.setResponses(stage==="polish"?[abort]:[()=>fauxAssistantMessage([fauxText("稿")]),abort]);
    await assert.rejects(polishText("原文", {...config,signal:controller.signal}),{name:"AbortError"});
  }
});
