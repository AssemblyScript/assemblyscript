function accept<T>(value: T): void {}

function generic<T>(): void {}

class Example {
  static generic<T>(): void {}
}

// Passing an unspecialized generic function as an argument should fail
accept(generic);
accept(Example.generic);
