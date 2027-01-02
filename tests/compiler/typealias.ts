export type alias = i32;
// TODO: Without 'export' this yields 'ERROR TS2395: Individual declarations in merged declaration...'
// which differs from TypeScript, but we don't have individual element and type spaces per file and this
// just merges.

export function alias(a: alias): alias {
  return a;
}

function outer_function(): void {
  type alias = i64;
  type Outer = alias;
  type Default<T = alias> = T;
  let alias: alias = 1;
  assert(nameof(alias) == nameof<i64>());
  function inner_function(): void {
    type alias = f64;
    let alias: alias = 1;
    assert(nameof(alias) == nameof<f64>());

    // Aliased type and default type arguments should resolve in the declaring scope
    assert(nameof<Outer>() == nameof<i64>());
    assert(nameof<Default>() == nameof<i64>());
    assert(nameof<Default<alias>>() == nameof<f64>());
  }
  inner_function();
}
outer_function();

function generic_type_alias(): void {
  type V<T> = Array<T>;
  assert(idof<V<i32>>() == idof<Array<i32>>());
}
generic_type_alias();


function alias_in_type_arguments(): void {
  type alias = i64;
  assert(idof<Array<alias>>() == idof<Array<i64>>());

  // Builtin types should resolve their type argument in the current scope
  type Fn = () => alias;
  assert(nameof<native<alias>>() == nameof<i64>());
  assert(nameof<returnof<Fn>>() == nameof<i64>());
}
alias_in_type_arguments();
