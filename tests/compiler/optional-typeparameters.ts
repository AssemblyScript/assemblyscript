function testConcrete<T, U = i32>(a: T): U {
  return a;
}

function testDerived<T, U = T>(a: T): U {
  return a;
}

testConcrete<i32>(1);
testDerived<i32>(2);

// An inferred type argument should be available to subsequent defaults
assert(testDerived(3.5) == 3.5);

namespace Scoped {
  type Word = i64;
  export function test<T, U = Word>(): void {
    assert(sizeof<T>() == 2);
    assert(sizeof<U>() == 8);
  }

  class Base<Word> {}

  export class Derived extends Base<i16> {
    width<T, U = Word>(value: T): usize {
      return sizeof<U>();
    }
  }
}

// Explicit type arguments should resolve at the call site, defaults at the declaration
{
  type Word = i16;
  Scoped.test<Word>();
}

// A base class's type parameter should not shadow an alias in a derived method's default
{
  let derived = new Scoped.Derived();
  assert(derived.width<i32>(42) == 8);
  assert(derived.width(42.0) == 8);
}

class TestConcrete<T, U = i32> {
  test<V = i32>(a: T, b: U): V {
    return a + b;
  }
}

class TestDerived<T, U = T> {
  test<V = U>(a: T, b: U): V {
    return a + b;
  }
}

var tConcrete = new TestConcrete<i32>();
tConcrete.test<i32>(1, 2);
var tDerived = new TestDerived<f64>();
tDerived.test<f64>(1, 2);

class TestMethodDerived<T> {
  test<U = T[]>(): void {
    assert(idof<U>() == idof<T[]>());
  }

  // A method's default should use the receiver's type arguments
  testScoped<U, V = T>(): void {
    assert(isFloat<U>());
    assert(isString<V>());
  }
}
class TestMethodDerived2<T> {
  foo(v: TestMethodDerived<string>): void {
    v.test();
    v.testScoped<T>();
  }
}

var tMethodDerived = new TestMethodDerived<string>();
tMethodDerived.test();
var tMethodDerived2 = new TestMethodDerived2<f64>();
tMethodDerived2.foo(tMethodDerived);
