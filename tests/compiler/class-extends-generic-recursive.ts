class A<T> {}
class B extends A<B> {}
export function f(x: B): void {}
