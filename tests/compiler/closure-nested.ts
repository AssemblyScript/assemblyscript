// Nested closures: outer -> inner -> innerInner, and captures that
// skip a level. The inner-most closure must reach through the
// environment parent chain to the declaring function.

// Three levels: innerInner captures a variable owned by the outer function.
function testNestedClosureFunctions(): i32 {
  var a = 1;
  let outer = (): i32 => {
    let inner = (): i32 => {
      let innerInner = (): i32 => a + 1;
      return innerInner();
    };
    return inner();
  };
  return outer();
}
assert(testNestedClosureFunctions() == 2);

// Deeply nested chain: each level adds its own capture.
function testDeeplyNestedClosures(): i32 {
  var a = 1;
  let f1 = (): i32 => {
    var b = 10;
    let f2 = (): () => i32 => {
      var c = 100;
      return (): i32 => a + b + c;
    };
    return f2()();
  };
  return f1();
}
assert(testDeeplyNestedClosures() == 111);

// Nested arrows, each capturing from its own level.
function testNestedArrowFunctions(): i32 {
  var captured = 10;
  let inner = (): i32 => {
    let doubled = (): i32 => captured * 2;
    return doubled();
  };
  return inner();
}
assert(testNestedArrowFunctions() == 20);

// Capture discovered only inside a nested block, after other locals
// have been allocated (stresses late capture discovery).
function testLateCapture(cond: bool): i32 {
  var early1 = 1;
  var early2 = 2;
  var early3 = 3;
  if (cond) {
    var scoped = 10;
    {
      var deeper = 20;
      return ((): i32 => early1 + early2 + early3 + scoped + deeper)();
    }
  }
  return 0;
}
assert(testLateCapture(true) == 36);
assert(testLateCapture(false) == 0);

// Capture discovered only inside an inner closure (double-late discovery).
function testNestedLateCapture(): i32 {
  var x = 5;
  let f = (): i32 => {
    let g = (): i32 => x;
    return g() + 1;
  };
  return f();
}
assert(testNestedLateCapture() == 6);

// `this` capture: a method closure capturing the receiver.
class Counter {
  count: i32 = 0;
  makeIncrementer(): () => i32 {
    return (): i32 => {
      this.count = this.count + 1;
      return this.count;
    };
  }
}
let counter = new Counter();
let inc = counter.makeIncrementer();
assert(inc() == 1);
assert(inc() == 2);
assert(counter.count == 2);
