/** Trial hosts advertise a route lock, not a claim that a model call actually ran. */
export const TRIAL_M4_MODEL='MiniMax-M4'
export function trialM4Capability(provider:string):string {
  if(!/^[a-zA-Z0-9._-]{1,60}$/.test(provider))throw Error('Invalid trial DSH provider ID')
  return 'trial-m4-pinned:'+provider
}
