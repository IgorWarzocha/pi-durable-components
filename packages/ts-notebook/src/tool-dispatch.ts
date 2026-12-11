import { omitAudioUrls } from "../../execution/src/content-output.ts";
import type {
	NativeToolDefinition,
	RuntimeResponse,
	ToolExecutionContext,
} from "./runtime-contract.ts";

/** Cell-owned cancellation and observations for ordinary Durable registrations. */
export class NativeToolDispatch {
	private readonly cells = new Map<
		string,
		{
			context: ToolExecutionContext;
			tools: Map<string, NativeToolDefinition>;
			controllers: Set<AbortController>;
			notifications: string[];
		}
	>();
	bindCell(
		id: string,
		context: ToolExecutionContext,
		tools: Map<string, NativeToolDefinition>,
	): void {
		this.cells.set(id, {
			context,
			tools,
			controllers: new Set(),
			notifications: [],
		});
	}
	updateCellContext(id: string, context: ToolExecutionContext): void {
		const cell = this.cells.get(id);
		if (cell) cell.context = context;
	}
	async invokeDirect(
		id: string,
		_requestId: number,
		name: string,
		input: unknown,
	): Promise<unknown> {
		const cell = this.cells.get(id);
		if (!cell) throw new Error(`Notebook cell ${id} is not active`);
		const tool = cell.tools.get(name);
		if (!tool) throw new Error(`Tool ${name} is not selected`);
		const controller = new AbortController();
		cell.controllers.add(controller);
		try {
			return await tool.invoke(input, cell.context, controller.signal);
		} finally {
			cell.controllers.delete(controller);
		}
	}
	cancelCell(id: string): void {
		for (const controller of this.cells.get(id)?.controllers ?? [])
			controller.abort(new Error("Notebook tool callback cancelled"));
	}
	notifyDirect(id: string, text: string): void {
		const cell = this.cells.get(id);
		if (cell && cell.notifications.length < 100)
			cell.notifications.push(omitAudioUrls(text).slice(0, 16_384));
	}
	attach(response: RuntimeResponse): RuntimeResponse {
		const notifications =
			this.cells.get(response.cellId)?.notifications.splice(0) ?? [];
		return {
			...response,
			contentItems: [
				...response.contentItems,
				...notifications.map((text) => ({ type: "input_text" as const, text })),
			],
		};
	}
	closeCell(id: string): void {
		this.cancelCell(id);
		this.cells.delete(id);
	}
	clear(): void {
		for (const id of this.cells.keys()) this.closeCell(id);
	}
}
