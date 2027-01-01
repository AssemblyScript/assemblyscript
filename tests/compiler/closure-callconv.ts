// Calling-convention edge cases: closures invoked in argument position,
// cross-environment calls, and recursion through a closure variable.

// Closure invoked in argument position of another closure call.
function makeConst(v: i32): () => i32 {
  return (): i32 => v;
}
let outer = makeConst(1);
let inner = makeConst(2);
assert(outer() + inner() == 3);

// Closure passed as an argument and invoked inside another closure.
function testClosureArgInClosure(): i32 {
  var base = 100;
  let withBase = (f: () => i32): i32 => base + f();
  return withBase(makeConst(5));
}
assert(testClosureArgInClosure() == 105);

// Recursion through a closure variable.
function testRecursiveClosure(): i32 {
  var fib: (n: i32) => i32;
  fib = (n: i32): i32 => n <= 1 ? n : fib(n - 1) + fib(n - 2);
  return fib(10);
}
assert(testRecursiveClosure() == 55);

// A closure calling other closures that capture different environments.
function testCrossEnvCalls(): i32 {
  var a = 1;
  var b = 1000;
  let getA = (): i32 => a;
  let getB = (): i32 => b;
  let combined = (): i32 => getA() + getB();
  return combined();
}
assert(testCrossEnvCalls() == 1001);

// Indirect call through a function-typed parameter holding a closure.
function applyTwice(f: () => i32): i32 {
  return f() + f();
}
assert(applyTwice(makeConst(21)) == 42);
