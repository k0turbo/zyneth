import test from "node:test";
import assert from "node:assert/strict";
import {tradingFee,netUsdc,minimumGrossUsdc,tradingFeePolicy,PRODUCTION_FEE_RECIPIENT,requireProductionFeeRecipient} from "../backend/trading-fees.mjs";

test("inclusive fees conserve USDC and minimum gross conversion guarantees the smallest net floor",()=>{
  assert.equal(tradingFee(100000000n),500000n);assert.equal(netUsdc(100000000n),99500000n);
  for(let carry=0n;carry<200n;carry++)for(const net of [1n,2n,198n,199n,200n,201n,99500000n,(1n<<128n)-1n]){
    const gross=minimumGrossUsdc(net,carry);
    assert.equal(netUsdc(gross,carry),net);
    assert.ok(netUsdc(gross-1n,carry)<net);
    assert.equal(netUsdc(gross,carry)+tradingFee(gross,carry),gross);
  }
  assert.throws(()=>minimumGrossUsdc(0n));
  let previous=0n,fees=0n;for(const gross of [1n,99n,99n,1n,77777777n]){fees+=tradingFee(gross,previous);previous+=gross;}
  assert.equal(fees,tradingFee(previous));
});

test("trading policy requires an explicit nonzero fee recipient, never a treasury fallback",()=>{
  const usdc="0x0000000000000000000000000000000000000001";
  assert.throws(()=>tradingFeePolicy({usdc}));
  assert.throws(()=>tradingFeePolicy({usdc,feeRecipient:"0x"+"0".repeat(40)}));
  requireProductionFeeRecipient({feeRecipient:PRODUCTION_FEE_RECIPIENT});
  assert.throws(()=>requireProductionFeeRecipient({feeRecipient:usdc}));
});
