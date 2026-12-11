const JS_CELL_DESCRIPTION = `JavaScript computation/tool calls; source ONLY, NO JSON/fences
Optional // @exec: {"yield_time_ms": 10000, "max_output_tokens": 1000}; defaults=30000ms/10000tokens
All tools.* are async and MUST be awaited; bare values discarded→emit with text(value) (or content(value) for {type} blocks);`;

export const EXEC_DESCRIPTION = `${JS_CELL_DESCRIPTION} notify(value)→emit; globals: tools, text, image, generatedImage, store, load, exit, setTimeout, clearTimeout, ALL_TOOLS`;

export const ISOLATED_EXEC_GUIDANCE =
	'Concurrent isolated: // @exec: {"isolated":true}; last checkpoint; shared vars unchanged';

export const VM_EXEC_DESCRIPTION = `${JS_CELL_DESCRIPTION} globals: tools, text, image, notify, generatedImage, store, load, exit, console, ALL_TOOLS`;

export const WAIT_DESCRIPTION = "Resume or terminate a yielded exec cell";
