import {PrivyClient} from "@privy-io/node";
import {getAddress,ZeroAddress} from "ethers";
import {ExecutionError,requireExecution} from "../errors.mjs";

/// Use only provider-verified account data. Client-supplied wallet addresses never establish ownership.
export function embeddedIdentity(user,userId) {
  requireExecution(user?.id===userId && Array.isArray(user.linked_accounts),"INVALID_IDENTITY","Could not verify this account",401);
  requireExecution(user.linked_accounts.some(account=>["google_oauth","apple_oauth"].includes(account.type)),
    "SOCIAL_LOGIN_REQUIRED","Sign in with Google or Apple",401);
  const wallets=user.linked_accounts.filter(account=>account.type==="wallet" && account.chain_type==="ethereum"
    && account.wallet_client_type==="privy" && account.connector_type==="embedded" && account.wallet_index===0);
  requireExecution(wallets.length===1 && typeof wallets[0].id==="string" && wallets[0].id.length>0, "WALLET_PROVISIONING", "Your portfolio account is still being created. Please retry shortly",425);
  const wallet=wallets[0];
  requireExecution(wallet.user_can_sign===true && wallet.delegated===false && wallet.imported===false,
    "UNSUPPORTED_WALLET","This release requires a user-controlled, automatically created portfolio wallet",409);
  let address;try{address=getAddress(wallet.address);if(address===ZeroAddress)throw Error();}catch{throw new ExecutionError("INVALID_IDENTITY","Wallet verification failed",401);}
  return {userId,walletId:wallet.id,address};
}

export function createIdentityVerifier({appId,appSecret,appClientId="root",verificationKey,client}) {
  requireExecution(typeof appId==="string" && appId.length>0 && typeof appSecret==="string" && appSecret.length>0,
    "AUTH_UNAVAILABLE","Social sign-in is not configured",503);
  const privy=client??new PrivyClient({appId,appSecret,jwtVerificationKey:verificationKey,timeout:10000,maxRetries:0});
  return {appId,appClientId,async verify(accessToken) {
    requireExecution(typeof accessToken==="string" && accessToken.length<=8192,"UNAUTHORIZED","Sign in to continue",401);
    let claims,user;
    try {
      claims=await privy.utils().auth().verifyAccessToken(accessToken);
      // Read this additional claim only after cryptographic verification by Privy's SDK.
      const payload=JSON.parse(Buffer.from(accessToken.split(".")[1],"base64url").toString("utf8"));
      requireExecution((payload.app_client_id??"root")===appClientId,"UNAUTHORIZED","Sign in to continue",401);
      user=await privy.users()._get(claims.user_id);
    } catch(error) {if(error instanceof ExecutionError)throw error;throw new ExecutionError("UNAUTHORIZED","Sign in to continue",401);}
    requireExecution(claims.app_id===appId && claims.issuer==="privy.io" && typeof claims.session_id==="string"
      && claims.session_id.length>0 && claims.session_id.length<=256 && Number.isSafeInteger(claims.expiration) && claims.expiration*1000>Date.now(),
      "UNAUTHORIZED","Sign in to continue",401);
    return {...embeddedIdentity(user,claims.user_id),sid:`${appId}:${claims.session_id}`,expiresAt:claims.expiration*1000};
  }};
}
