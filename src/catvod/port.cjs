/**
 * CatVod bundle 的端口宿主桩。
 *
 * 同一个全局变量在不同 bundle 里有两种写法：
 *   - 当数字用：`http://127.0.0.1:${catDartServerPort}`
 *   - 当函数调：`catDartServerPort()`
 * 只给数字会让第二种直接抛 `... is not a function`，源能启动却取不到配置。
 * 返回一个可调用、又能隐式转成数字的函数，两种写法都成立。
 */
function callablePort(port) {
  const value = Number(port) || 0;
  function dartPort() {
    return value;
  }
  dartPort.valueOf = () => value;
  dartPort.toString = () => String(value);
  dartPort[Symbol.toPrimitive] = () => value;
  return dartPort;
}

module.exports = { callablePort };
