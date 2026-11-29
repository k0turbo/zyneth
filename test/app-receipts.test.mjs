import test from "node:test";
import assert from "node:assert/strict";
import {PortfolioService} from "../backend/app/portfolio.mjs";

const owner="0x0000000000000000000000000000000000000011",vault="0x0000000000000000000000000000000000000022";
const hash="0x"+"a".repeat(64),blockHash="0x"+"b".repeat(64);
function fixture(){
  const state={transaction:{hash,from:owner,to:vault,input:"0xabcd",value:"0x0",chainId:"0x2105",nonce:"0x7"},
    receipt:{transactionHash:hash,status:"0x1",blockNumber:"0x5",blockHash,logs:[]},canonical:blockHash,nonce:"0x8"};
  const provider={send:async method=>{
    if(method==="eth_getTransactionByHash")return state.transaction;
    if(method==="eth_getTransactionReceipt")return state.receipt;
    if(method==="eth_getBlockByNumber")return {hash:state.canonical};
    if(method==="eth_getTransactionCount")return state.nonce;
    throw Error("Unexpected or mutating RPC: "+method);
  }};
  const service=new PortfolioService({planner:{config:{}},chain:{provider},catalog:{}});
  service.snapshot=async()=>({number:10,tag:"0xa"});
  const review={kind:"execute",context:{owner},payload:{transaction:{from:owner,to:vault,data:"0xabcd"}}};
  const inspect=previous=>service.inspect({wallet:owner},review,hash,previous);
  return {state,inspect};
}

test("receipt states require matching transaction identity and canonical successful inclusion",async()=>{
  const {state,inspect}=fixture();
  assert.equal((await inspect()).status,"confirmed");
  state.receipt.status="0x0";assert.equal((await inspect()).status,"reverted");
  state.canonical="0x"+"c".repeat(64);assert.equal((await inspect()).status,"reorged");
  state.receipt=null;assert.equal((await inspect()).status,"replaced_or_dropped");
  state.nonce="0x7";assert.equal((await inspect()).status,"submitted");
  state.transaction.to=owner;await assert.rejects(inspect(),error=>error.code==="TRANSACTION_MISMATCH");
  state.transaction=null;assert.equal((await inspect()).status,"unverified");
});

test("temporarily missing RPC records cannot alone prove a reorg; the previous block is checked",async()=>{
  const {state,inspect}=fixture(),previous={block_hash:blockHash,block_number:5,nonce:"7"};
  state.transaction=null;state.receipt=null;
  assert.equal((await inspect(previous)).status,"unverified");
  state.canonical=null;assert.equal((await inspect(previous)).status,"reorged");
});
