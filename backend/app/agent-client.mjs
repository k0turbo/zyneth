import {Client} from "eve/client";
import {issueAgentGrant} from "../thesis/policy.mjs";
import {requireExecution} from "../errors.mjs";

/// Server-to-server transport only. Neither raw session IDs nor grants reach a browser.
export class AgentClient {
  constructor({url,secret}){
    const parsed=new URL(url);
    requireExecution(parsed.protocol==="https:"||(parsed.protocol==="http:"&&["localhost","127.0.0.1","[::1]"].includes(parsed.hostname)),"INVALID_CONFIG","Agent transport must be private HTTPS or loopback",503);
    requireExecution(parsed.pathname==="/"&&!parsed.search&&!parsed.hash&&!parsed.username&&!parsed.password&&Buffer.byteLength(secret??"")>=32,"INVALID_CONFIG","Invalid private agent configuration",503);
    this.url=parsed.origin;this.secret=secret;
  }
  client(context,sessionId=null,agreement=null){return new Client({baseUrl:this.url,auth:{bearer:()=>issueAgentGrant(context,this.secret,{sessionId,agreement})},redirect:"error"});}
  async create(context,signal){
    const {session}=await this.client(context).sessions.create({signal});
    requireExecution(/^wrun_[A-Za-z0-9_-]{1,160}$/.test(session.id),"INVALID_AGENT_RESPONSE","Could not create conversation",503);
    return session.id;
  }
  async send(conversation,text,signal){
    const session=this.client(conversation.context,conversation.session_id,conversation.agreement??null).sessions.attach(conversation.session_id);
    const delivery=await session.send(text,{signal,turnPolicy:"queue"});
    return {accepted:true,deliveryId:delivery.deliveryId};
  }
  async cancel(conversation,signal){
    const session=this.client(conversation.context,conversation.session_id).sessions.attach(conversation.session_id);
    await session.cancel({signal});return {cancellationRequested:true};
  }
  async read(conversation,cursor,consume,signal){
    const session=this.client(conversation.context,conversation.session_id).sessions.attach(conversation.session_id);
    let count=0,bytes=0;
    for await(const event of session.stream({startIndex:cursor,follow:false,reconnect:false,signal})){
      bytes+=Buffer.byteLength(JSON.stringify(event));count++;
      requireExecution(bytes<=2097152&&count<=2000,"STREAM_LIMIT","Conversation event batch exceeded its limit",503);
      await consume(event);
      if(count>=200&&event.meta.endOfLine!==false)break;
    }
    return session.state.streamIndex;
  }
}
