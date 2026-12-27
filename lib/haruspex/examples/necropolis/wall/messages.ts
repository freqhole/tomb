export const messages = {
  heading: "painting board",
  board: "painting board; use arrow keys to select a cell and space to paint",
  clear: "clear",
  restore: "restore logo",
  position: (x: number, y: number, color: string) => `cell ${x}, ${y}: ${color}`,
};
