// GC safety: captured managed references must survive collection.
// (Probabilistic against a raw __alloc design; the regression gate
// for the Slot/Env implementation.)

class Box {
  constructor(public v: i32) {}
}

// Captured managed reference survives allocation pressure.
function makeBoxReader(): () => i32 {
  var box = new Box(42);
  return (): i32 => box.v;
}
let reader = makeBoxReader();
for (let i = 0; i < 1000; i++) {
  let junk = new Box(i);
  if (false) assert(junk.v == -1);
}
assert(reader() == 42);

// Captured string survives allocation pressure.
function makeStringReader(): () => string {
  var s = "hello";
  return (): string => s;
}
let stringReader = makeStringReader();
for (let i = 0; i < 1000; i++) {
  let junk = "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
  if (false) assert(junk.length == -1);
}
assert(stringReader() == "hello");

// Closures stored in a managed container keep env and captures alive.
let fns: Array<() => i32> = [];
function makeReader(box: Box): () => i32 {
  return (): i32 => box.v;
}
for (let i = 0; i < 10; i++) {
  fns.push(makeReader(new Box(i * 10)));
}
for (let i = 0; i < 1000; i++) {
  let junk = new Box(i);
  if (false) assert(junk.v == -1);
}
let total = 0;
for (let i = 0; i < fns.length; i++) total += fns[i]();
assert(total == 450);
