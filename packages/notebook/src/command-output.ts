export const commandOutputFormatterSource = `(value, plain) => {
  const metadata = Object.fromEntries(Object.entries(value).filter(([key]) =>
    key !== "output" && key !== "chunk_id" && key !== "wall_time_seconds"
    && (key !== "original_token_count" || value.truncated)));
  if (plain && Object.keys(metadata).length === 1 && metadata.exit_code === 0)
    return value.output || '{"exit_code":0}';
  const projected = plain ? metadata : { output: value.output, ...metadata };
  let text;
  try { text = JSON.stringify(projected); } catch { text = String(projected); }
  return plain ? text + "\\nOutput:\\n" + value.output : text;
}`;
