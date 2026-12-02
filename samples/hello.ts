// A tiny example module used to try out Code Judge.

interface Person {
  name: string;
}

/** Builds the greeting for a person. */
export function greet(person: Person): string {
  const quote = '"';
  return `Hello, ${person.name}!${quote}`;
}

console.log(greet({ name: "world" }));
