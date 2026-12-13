/** Replay each historical test file against both sides of its fix, offline. */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

mkdirSync(".data/eval",{recursive:true});
const root=mkdtempSync(".data/eval/history-");
const git=(...args:string[])=>execFileSync("git",args);
for(const [before,fix,suite] of [
  ["6a3a053","c981933","guardrails"],
  ["c981933","42f3f63","workflow-regression"],
]){
  for(const rev of [before,fix]){
    const dir=join(root,fix+"-"+rev);
    mkdirSync(dir);
    for(const file of git("ls-tree","--name-only",rev+":src").toString().trim().split("\n")){
      if(file.endsWith(".ts"))writeFileSync(join(dir,file),git("show",rev+":src/"+file));
    }
    const file=suite+".test.ts";
    writeFileSync(join(dir,file),git("show",fix+":src/"+file));
    const checks=[join(dir,file)];
    if(fix==="c981933"){
      const path=join(dir,"contracts.test.ts");
      writeFileSync(path,readFileSync("evaluation/contracts.test.ts","utf8").replaceAll("../src/","./"));
      checks.push(path);
    }
    const result=spawnSync(process.execPath,["--import","tsx","--test","--test-reporter=tap",...checks],{encoding:"utf8"});
    if(result.error)throw result.error;
    writeFileSync(join(dir,"result.tap"),result.stdout+result.stderr);
    console.log(rev,suite,result.stdout.match(/^not ok .+|^# (?:pass|fail) .+/gm));
    assert.match(result.stdout,/^# pass \d+/m);
    assert.equal(result.status,rev===fix?0:1);
    const failures=rev===fix?0:suite==="guardrails"?12:2;
    assert.match(result.stdout,new RegExp("^# fail "+failures+"$","m"));
    if(rev!==fix){
      assert.match(result.stdout,/ERR_ASSERTION/);
      if(suite==="guardrails")assert.equal(result.stdout.match(/Counterexample:/g)?.length,5);
    }
  }
}
