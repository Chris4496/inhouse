/** pi may report cancelling a pending tool as an AbortError instead of the "aborted" stop reason. */
export function isAbortMessage(text?: string) {
	return typeof text === "string" && /^(?:AbortError:\s*)?(?:(?:this|the) )?operation (?:was )?aborted\.?$/i.test(text.trim());
}
