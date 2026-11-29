import {ExecutionError,requireExecution} from "../errors.mjs";

/// Timed-out work keeps its capacity until the underlying task actually settles.
export class WorkPool {
  constructor({max=4,perAccount=2,timeoutMs=45000}={}){this.max=max;this.perAccount=perAccount;this.timeoutMs=timeoutMs;this.active=0;this.accounts=new Map();}
  async run(account,work,externalSignal){
    requireExecution(this.active<this.max&&(this.accounts.get(account)??0)<this.perAccount,"SERVICE_BUSY","Please wait for the current request",429);
    this.active++;this.accounts.set(account,(this.accounts.get(account)??0)+1);
    const controller=new AbortController(),signal=externalSignal?AbortSignal.any([externalSignal,controller.signal]):controller.signal;
    let timer;
    const deadline=new Promise((resolve,reject)=>{timer=setTimeout(()=>{controller.abort();reject(new ExecutionError("SERVICE_TIMEOUT","Request timed out; refresh before retrying",503));},this.timeoutMs);});
    const pending=Promise.resolve().then(()=>work(signal)).finally(()=>{
      this.active--;const count=this.accounts.get(account)-1;if(count)this.accounts.set(account,count);else this.accounts.delete(account);
    });
    try{return await Promise.race([pending,deadline]);}finally{clearTimeout(timer);}
  }
}
