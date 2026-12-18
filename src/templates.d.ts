declare module "*.md" {
  const content: string;
  export default content;
}

// Bun imports a .wasm file as its path (embedded in a compiled binary).
declare module "*.wasm" {
  const path: string;
  export default path;
}

// Bun imports a .ttf file as its path (embedded in a compiled binary).
declare module "*.ttf" {
  const path: string;
  export default path;
}

// A .txt file imported `with { type: "text" }` is its contents.
declare module "*.txt" {
  const content: string;
  export default content;
}
