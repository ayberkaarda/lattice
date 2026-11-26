let counter = 0;

/** Returns a document-unique id such as `lt-field-3`, for wiring labels and descriptions. */
export function uniqueId(prefix: string): string {
  counter += 1;
  return `${prefix}-${String(counter)}`;
}
