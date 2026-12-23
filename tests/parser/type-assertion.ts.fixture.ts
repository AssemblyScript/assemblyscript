<i32>a;
<i32>a++;
<i32>a--;
<i32>++a;
<i32>--a;
<i32>-a++;
<i32>a.b++;
<i32>a[0]++;
<i32>a()[0]--;
<f64><i32>a++;
<i32>a++ + b;
<i32>a + b++;
(<i32>a)++;
// ERROR 2357: "The operand of an increment or decrement operator must be a variable or a property access." in type-assertion.ts(13,1+8)
