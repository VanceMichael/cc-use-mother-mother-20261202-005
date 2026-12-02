# 桦岭配电并网办理台

开发商提交接入申请和准备材料，运营方完成准备度核验、并网批次研究、报价和工程履约。每次办理都可从原项目回查，规划员能追溯馈线、公共线路和站点的限额如何共同约束同批申请。系统保存的是接入办理记录、模拟金额和本地材料索引。

## 运行

使用 Node.js 22.16+、npm 和锁定的 TypeScript 编译器。构建后服务只使用 Node.js 自带的 HTTP、SQLite、加密和文件接口。

```bash
npm run build
npm test
npm run acceptance
PORT=8080 npm start
curl -fsS http://127.0.0.1:8080/health
curl -fsS -H 'Authorization: Bearer demo-plan' http://127.0.0.1:8080/v1/projects
```

演示服务监听 `127.0.0.1`，每次启动独立初始化内存数据库。默认端口为 8080，`--port` 优先于 `PORT`，端口 0 由系统分配。需要单独准备开发环境时，可按锁文件执行 `npm ci --ignore-scripts`。已准备依赖的环境可离线构建、启动和运行测试。

演示包含一条两馈线共用的上游线路、一份既有容量承诺、两项相依的工程，以及两个组织各自的申请。东侧申请已通过准备度审查，西侧申请等待补证；日期按启动时的 UTC 日历日生成。演示人员与公开的合成身份见 [fixtures/actors.json](fixtures/actors.json)，网架见 [fixtures/grid.json](fixtures/grid.json)。

持久化模式从空库开始，由规划员发布首个版本，数据库和身份名册分别存放在明确指定的位置。

```bash
PORT=8080 npm start -- --mode=live --db=/var/lib/connections/desk.sqlite --actors=/var/lib/connections/actors.json
```

路径使用规范的绝对路径。父目录必须已存在、经过真实路径检查，且仅可由所有者写入。名册和现有数据库及 SQLite 附属文件必须是普通私有文件，权限可设为 `0600`。新数据库及附属文件由服务使用私有权限创建。名册格式与演示一致，每个正式 Bearer 凭据至少 32 字符，由部署者独立生成并分配给明确的单角色人员。开发商身份必须声明所属组织。名册修改后重启生效。持久化入口也绑定在回环地址，对外接入时由部署方在受控入口终止 TLS。

## 办理契约

- 地点和材料以本地合成编号、文字摘要和观察时段描述。材料版本为整份替换，原记录与一次性审核决定可追溯。审查员逐项核对材料。有效的土地或建设材料可通过准备度审查，另有核验过的战略材料时升级到战略层。准备度有效期以支持当前等级的材料有效期为准。
- 规划员发布完整的网架版本，指定起始生效日，以 `baseVersion` 与上一版本衔接。同日以最后发布的版本为准，可以增加未来版本。项目使用径向的馈线、线路、站点路径，两个固定时段各自核算进口和出口。申报功率在两个时段相同，两个方向分别叠加。
- 工程依赖取本项和前置工程中最迟的预计可用日，只有资产升级和前置关系都有效的工程参与计划容量。研究用临时容量账按战略层、当前材料版本提交时刻、项目编号顺序尝试。对每个项目找其窗口内最早可持续的日期，纳入后续版本、既有承诺边界和其他分配。分配记录较早失败的原因，候补保留瓶颈时段、方向、位置和模型版本。
- 研究分配供运营人员签发报价。签发时核对网架序列、准备度、占位冲突、路径、工程与成本。报价是有期限的容量和预算占位，接受即转成持续承诺。撤回和到期释放占位，同一研究对同项目只签发一次。已发出的有效报价可在兼容的改版后继续接受，历史研究在改版后仍可查。改版会校验现有占位与承诺的路径、容量及约定工程。
- 共同工程预算按研究中依赖该项工程的各项目分摊。先扣除已有有效占位及接受后的份额，再按每个项目较大的申报方向功率加权分配，余分按小数余量、研究顺位处理。接受后形成固定成本承诺。账务有全局唯一的本地入账编号，退款引用同项目同工程的原收款。报表区分已占位、已承诺、净到账和待收。
- 里程碑按设计、施工、保护整定登记。试运行需要接入日已到、项目里程碑和相关共享工程完备。正式投产需要独立批准试运行及共同工程款结清；如果申请后发生退款，审批时重新核对。投运申请使用各自的证据编号并记录独立决定。开发商可查本组织项目、关联工程状态和下一步，运营人员可按角色查相应的完整台账。

上述时段、成本、规则和网架用于当地合成演示。日期统一使用 UTC，`YYYY-MM-DD` 是业务日。原有承诺的终止日是首个不占用容量的日历日。所有金额均为整数英镑便士，所有容量为整数 kW。网架为用于业务研究的有向树，实际工程仍按运营单位的正式流程办理。

## HTTP API

除 `GET /health` 外均使用 `/v1` 前缀及 `Authorization: Bearer …`。写接口接受最多 256 KiB 的 JSON 对象，每次写入带 `Idempotency-Key`。同一身份用同一操作键重试同一路径和请求体时返回最初成功的状态与正文，并标注 `Idempotency-Replayed: true`。对象的键顺序不影响复用，数组顺序有业务含义。对已成功操作复用键但更改请求会返回 409。失败不会记录成功回执，调用方可在条件补足后重试。查询返回实时状态，重放返回当时的原始回执。

| 方法和路径（省略 `/v1`） | 办理角色 | 请求或读取内容 |
| --- | --- | --- |
| `GET /projects`、`GET /projects/:projectId` | 已认证人员，开发商按组织限制 | 项目列表或项目办件、材料、研究、报价、共享工程、成本和历史 |
| `POST /projects` | developer | 项目名称 `title` 和下列申报字段 |
| `POST /projects/:projectId/dossiers` | developer | `baseVersion` 和完整申报字段 |
| `POST /projects/:projectId/reviews` | reviewer | `version`、`decision`、`checks`、`reason` |
| `GET /grid/versions` | planner、offer、engineer、commissioner | 生效版本与不可覆盖的发布记录 |
| `POST /grid/versions` | planner | `baseVersion`、`effectiveFrom`、`assumption`、`assets`、`existing`、`works` |
| `GET /grid/feeders/:feederId/headroom/:on` | planner、offer | 查询日前瞻可用余量和占用来源 |
| `GET /grid/works/:workId/dependencies/:on` | planner、engineer、commissioner | 有效计划、前置关系、在案完工记录 |
| `GET /grid/work-completions` | planner、engineer、commissioner | 共享工程完工台账 |
| `POST /grid/works/:workId/completion` | engineer | `gridVersion`、`on`、`evidence` |
| `GET /grid/works/:workId/costs` | planner、offer、finance | 跨项目工程资金承诺与本地结算 |
| `POST /studies`、`GET /studies/:studyId` | 写入 planner，读取 planner、offer | 写入 `title`、`gridVersion` 和项目编号数组 `candidates`，读出冻结结果 |
| `POST /projects/:projectId/offers` | offer | `studyId`、`validSeconds`（1 至 604800）、`conditions` |
| `POST /projects/:projectId/offers/:offerId/decision` | developer、offer，接受仅 developer | `decision` 为 `accept` 或 `withdraw`，另附 `reason` |
| `POST /projects/:projectId/milestones` | engineer | `kind` 为 `design`、`construction` 或 `protection`，以及 `on`、`evidence`、`note` |
| `POST /projects/:projectId/costs` | finance | `bookingRef`、`workId`、`direction`（`receipt` 或 `refund`）、`pence`、`on`、`reason`，退款加 `receiptRef` |
| `POST /projects/:projectId/commissioning` | engineer | `stage` 为 `trial` 或 `formal`，以及 `on`、`evidence`、`note` |
| `POST /projects/:projectId/commissioning/:commissionId/decision` | commissioner | `decision` 为 `approve` 或 `reject`，以及 `reason` |

申报字段包括 `location`、`feederId`、`technology`（`generation`、`storage` 或 `demand`）、`demand`（`importKw`、`exportKw`）、`earliest`、`latest` 和 `evidence`。每份材料写明 `kind`（`land`、`construction` 或 `strategy`）、`reference`、`observedOn`、`expiresOn` 及 `note`。审核决定为 `approve`、`request_evidence` 或 `reject`。每项核验填写材料 `reference`、`result`（`verified` 或 `rejected`）及 `reason`。

网架资产使用 `id`、`kind`、`parentId`、`name` 和 `limits`，站点的 `parentId` 为 null。每组额度按 `peak` 和 `offPeak` 分开，各含 `importKw` 和 `exportKw`。既有承诺包含 `id`、`feederId`、`startsOn`、`endsOn` 和 `demand`，无限期承诺用 null 结束日期。工程包含 `id`、`assetId`、`name`、`inServiceOn`、`prerequisites`、`extra` 和 `budgetPence`。例子见网架样本，其 `daysAfterStart` 在引导时会转换为真实请求字段 `inServiceOn`。

成功建立的记录一般为 201，决定与查询为 200。错误形状为 `{ "error": { "code": "...", "message": "...", "details": ... } }`。400 表示输入契约错误，401 或 403 表示身份或岗位权限不足，404 也用于组织范围外的项目。409 为可解释的业务冲突，503 表示暂时竞争写锁。项目查询的 `actions` 给出下一办理动作、角色、关联编号及当前阻挡条件。规划及报价岗还可查询候选报价的有效期与签发障碍。

## 项目组织与验证

`src/intake` 管理项目证据与审查，`src/grid` 持有模型时间线、工程依赖及批次容量研究，`src/agreements` 处理报价和占位，`src/delivery` 管理成本与投运。HTTP 路由负责权限和事务内编排。SQLite 串行化写入，使办理状态、审计和幂等回执一次提交。报价到期按绝对时间判断，业务请求接续处理已经到期的记录。

`npm test` 运行分职责的 HTTP 场景。它涵盖不同组织的访问、被拒材料、时段和双向瓶颈、占位之间的冲突、网架保护、退款和独立投产审核。`npm run acceptance` 从 HTTP 走过完整接入过程，并启动持久化进程验证强制中断后的恢复。运行过程使用隔离的合成数据。
