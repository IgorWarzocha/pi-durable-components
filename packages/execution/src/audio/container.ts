/** Header fields and nested container views. Never decode or copy entire media payloads. */
export function ascii(data: DataView, start: number, length: number): string {
	const end = Math.min(start + length, data.byteLength);
	let result = "";
	for (let i = start; i < end; i++)
		result += String.fromCharCode(data.getUint8(i));
	return result;
}

export function section(
	data: DataView,
	start: number,
	end = data.byteLength,
): DataView {
	return new DataView(data.buffer, data.byteOffset + start, end - start);
}
