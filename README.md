# Plist Editor for Orca

在 Orca 中以「键 / 类型 / 值」树形视图预览和编辑 XML 或二进制 `.plist`，支持字典、数组、字符串、整数、实数、布尔值、日期和数据。可以重命名字典键、增删节点，并在当前会话撤销或重做。保存不会转换格式；XML 只修改相应片段，保留其余源文本、键顺序和注释。

## 加载和使用

需要 Orca 桌面版 1.4.326 或更新版本。

```sh
orca plugin check .
orca plugin test .
orca plugin dev load .
```

首次加载按终端提示批准。打开 `.plist` 后在编辑区选择 **Plist Editor**，或用下面的命令打开样例：

```sh
orca plugin open local.plist-editor --editor examples/sample.plist
orca plugin open local.plist-editor --editor examples/sample.binary.plist
```

双击字典键或标量值，在对应单元格内编辑。选中行后按 Enter 进入编辑，再按 Enter 或点 ✓ 确认。单击值单元格后按 Enter 会编辑值；未指定单元格时优先编辑字典键。按 Esc、点 × 或切换到其他单元格取消。编辑多行内容时，按 Shift+Enter 换行。方向键 ↑ / ↓ 在当前列切换行；Ctrl+F / B / P / N 分别等同于右 / 左 / 上 / 下。← / → 折叠或展开选中的字典和数组；在普通字典条目上，← 选中键，→ 选中值，再按 Enter 编辑。按 F2 编辑选中的键；原地编辑中按 Tab 可取消当前输入并切换到值。选中行的键右侧显示加、减按钮。容器行的加号添加子项，标量行的加号在下方插入同级项。按 ⌘S 保存到磁盘，只保存已确认的修改。

**格式限制：** 支持 UTF-8 XML 1.0（可有标准 Apple DOCTYPE）和标准 Apple `bplist00`。不支持旧式文本 plist、自定义 DTD、XML 处理指令，或包含 UID（如部分 NSKeyedArchiver 文件）、Set 等非标准节点的二进制文件。Orca 的字节编辑器模式不提供内置的 Source 文本编辑视图。
