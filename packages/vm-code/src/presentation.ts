import {
	executionCapability,
	executionDetail,
	executionSummary,
} from "../../execution/src/presentation.ts";

export type {
	ForwardedToolCall,
	ForwardedToolCalls,
	ForwardedToolStatus,
} from "../../execution/src/forwarded-tools.ts";
export { parseForwardedToolCalls } from "../../execution/src/forwarded-tools.ts";
export type {
	ExecutionCellReference,
	ExecutionCellStatus,
	ExecutionPresentationState as VmCodePresentationState,
	ExecutionResultReceipt,
	ExecutionSummaryModel,
} from "../../execution/src/presentation.ts";

export const vmCodeCapability = executionCapability("vm-code", [
	"exec",
	"wait",
]);
export const vmCodeSummary = executionSummary("VM Code");
export const vmCodeDetail = executionDetail;
