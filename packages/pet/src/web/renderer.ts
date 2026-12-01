import type { PetAction, PetCatalog } from "../protocol.ts";

export class PetRenderer {
	readonly #canvas: HTMLCanvasElement;
	readonly #context: CanvasRenderingContext2D;
	readonly #images = new Map<string, HTMLImageElement>();
	#catalog: PetCatalog | undefined;
	#action: PetAction | undefined;
	#drawnFrame: PetAction["frames"][number] | undefined;
	#startedAt = performance.now();
	#timer: ReturnType<typeof setTimeout> | undefined;

	constructor(canvas: HTMLCanvasElement) {
		this.#canvas = canvas;
		const context = canvas.getContext("2d", { alpha: true });
		if (!context) throw new Error("Canvas rendering is unavailable.");
		this.#context = context;
		new ResizeObserver(() => this.#resize()).observe(canvas);
		this.#resize();
	}

	async load(nextCatalog: PetCatalog): Promise<void> {
		this.#catalog = nextCatalog;
		this.#images.clear();
		const assets = new Set(
			[
				...Object.values(nextCatalog.actions),
				...Object.values(nextCatalog.directions),
			].map((catalogAction) => catalogAction.asset),
		);
		await Promise.all(
			[...assets].map(async (asset) => {
				const path = asset.split("/").map(encodeURIComponent).join("/");
				const image = new Image();
				image.src = new URL("images/" + path, location.href).href;
				await image.decode();
				if (image.naturalWidth * image.naturalHeight > 16_000_000) {
					throw new Error(
						`Pet asset ${asset} exceeds the decoded-pixel limit.`,
					);
				}
				this.#images.set(asset, image);
			}),
		);
		this.show(nextCatalog.defaultAction);
	}

	show(name: string): void {
		const action =
			this.#catalog?.actions[name] || this.#catalog?.directions[name];
		if (!action || (action === this.#action && name.startsWith("look-")))
			return;
		this.#action = action;
		this.#startedAt = performance.now();
		this.#drawnFrame = undefined;
		if (this.#timer) clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#advance();
	}

	#resize(): void {
		const rectangle = this.#canvas.getBoundingClientRect();
		const ratio = Math.min(devicePixelRatio || 1, 2);
		const width = Math.max(1, Math.round(rectangle.width * ratio));
		const height = Math.max(1, Math.round(rectangle.height * ratio));
		if (this.#canvas.width !== width || this.#canvas.height !== height) {
			this.#canvas.width = width;
			this.#canvas.height = height;
			const frame = this.#drawnFrame;
			this.#drawnFrame = undefined;
			this.#draw(frame || this.#action?.frames[0]);
		}
	}

	#draw(frame: PetAction["frames"][number] | undefined): void {
		const action = this.#action;
		if (!(frame && action)) return;
		const image = this.#images.get(action.asset);
		if (!image) return;
		const { width, height } = this.#canvas;
		this.#context.clearRect(0, 0, width, height);
		this.#context.imageSmoothingEnabled = true;
		this.#context.imageSmoothingQuality = "high";
		this.#context.drawImage(
			image,
			frame.x,
			frame.y,
			frame.width,
			frame.height,
			0,
			0,
			width,
			height,
		);
		this.#drawnFrame = frame;
	}

	#advance = (): void => {
		const action = this.#action;
		if (!action) return;
		const total = action.frames.reduce(
			(sum, animationFrame) => sum + animationFrame.durationMs,
			0,
		);
		let elapsed = performance.now() - this.#startedAt;
		if (action.loop) elapsed %= total;
		else if (elapsed >= total) {
			this.#draw(action.frames.at(-1));
			if (action.next) this.show(action.next);
			return;
		}
		let index = 0;
		let boundary = action.frames[0]?.durationMs || 0;
		while (index < action.frames.length - 1 && elapsed >= boundary) {
			index += 1;
			boundary += action.frames[index]?.durationMs || 0;
		}
		const frame = action.frames[index];
		if (frame !== this.#drawnFrame) this.#draw(frame);
		this.#timer = setTimeout(this.#advance, Math.max(16, boundary - elapsed));
	};
}
