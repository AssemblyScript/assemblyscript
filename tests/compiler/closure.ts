// Basic closure captures: parameters, var, let, writes, shared environments.

// Capture a parameter, read-only.
function testCaptureParam(x: i32): () => i32 {
  return (): i32 => x;
}
assert(testCaptureParam(42)() == 42);

// Capture a var, read-only.
function testCaptureVar(): () => i32 {
  var x = 100;
  return (): i32 => x;
}
assert(testCaptureVar()() == 100);

// Capture a let, read-only.
function testCaptureLet(): () => i32 {
  let x = 200;
  return (): i32 => x;
}
assert(testCaptureLet()() == 200);

// Writes through a closure mutate the captured variable (reference semantics).
function testClosureWrite(): i32 {
  var counter = 0;
  let increment = (): void => { counter = counter + 1; };
  let getCounter = (): i32 => counter;
  increment();
  increment();
  increment();
  return getCounter();
}
assert(testClosureWrite() == 3);

// Multiple captures at once.
function testMultipleCaptures(a: i32, b: i32): () => i32 {
  var c = 10;
  return (): i32 => a + b + c;
}
assert(testMultipleCaptures(1, 2)() == 13);

// Two closures created in the same scope share one environment.
function testSharedEnvironment(): i32 {
  var value = 0;
  let setter = (x: i32): void => { value = x; };
  let getter = (): i32 => value;
  setter(50);
  return getter();
}
assert(testSharedEnvironment() == 50);

// Closures from separate invocations get separate environments.
class CounterPair {
  inc!: () => void;
  get!: () => i32;
}
function makeCounter(): CounterPair {
  var count = 0;
  let pair = new CounterPair();
  pair.inc = (): void => { count = count + 1; };
  pair.get = (): i32 => count;
  return pair;
}
let pairA = makeCounter();
let pairB = makeCounter();
pairA.inc();
pairA.inc();
pairB.inc();
assert(pairA.get() == 2);
assert(pairB.get() == 1);

// Captured float and bool values.
function testCaptureMixed(): () => i32 {
  var f = 2.5;
  var flag = true;
  return (): i32 => {
    if (flag) return <i32>f + 1;
    return 0;
  };
}
assert(testCaptureMixed()() == 3);

// Captured string (managed reference).
function testCaptureString(): () => string {
  var s = "hello";
  return (): string => s;
}
assert(testCaptureString()() == "hello");

// Captured class instance (managed reference), read through the closure.
class Box {
  constructor(public v: i32) {}
}
function testCaptureClass(): () => i32 {
  var box = new Box(7);
  return (): i32 => box.v;
}
assert(testCaptureClass()() == 7);

// A captured local declared inside a loop gets a fresh environment
// per iteration: each closure keeps its own value.
function testLoopCapture(): i32 {
  let fns: Array<() => i32> = [];
  for (let i = 0; i < 5; i++) {
    var captured = i * 10;
    fns.push((): i32 => captured);
  }
  return fns[0]() + fns[1]() * 10 + fns[2]() * 100 + fns[3]() * 1000 + fns[4]() * 10000;
}
assert(testLoopCapture() == 0 + 10 * 10 + 20 * 100 + 30 * 1000 + 40 * 10000);

// An inner declaration shadows the outer local: the inner function
// must read its own `x`, not the captured one.
function testShadow(): i32 {
  var x = 100;
  let f = (): i32 => {
    var x = 5;
    return x;
  };
  return f() + x;
}
assert(testShadow() == 105);

// Increment and compound assignment through a closure.
function testIncrementCaptured(): i32 {
  var n = 0;
  let inc = (): void => { n++; };
  inc();
  inc();
  n += 10;
  return n;
}
assert(testIncrementCaptured() == 12);

// Rest parameters capturing an outer local (explicit contextual type).
function testRestCapture(): (nums: i32[]) => i32 {
  var offset = 100;
  return (...nums: i32[]): i32 => offset + nums.length;
}
assert(testRestCapture()([1, 2, 3]) == 103);

// A function expression that captures nothing allocates no environment.
function makePlain(): () => i32 {
  return (): i32 => 42;
}
assert(makePlain()() == 42);

// Writing a captured class field through the closure.
function testCaptureClassWrite(): i32 {
  var box = new Box(0);
  let set = (v: i32): void => { box.v = v; };
  set(99);
  return box.v;
}
assert(testCaptureClassWrite() == 99);
