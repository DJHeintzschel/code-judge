// A tiny example module used to try out Code Judge.

/**
 * Builds the greeting for the given name.
 * @param {string} name
 */
export function greet(name) {
  return `Hello, ${name}! // not a comment`;
}

const url = "https://example.com/#anchor";
const slashes = /\/\//g;

console.log(greet("world"), url.replace(slashes, "/"));
