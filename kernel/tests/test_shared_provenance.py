"""权重溯源旁证（§8.1 第 4 条）与它在 `GET /api/status` 的 `problems` 里的表现。

旁证文件 = 每份权重旁边一份 `<权重文件>.provenance.json`，九个字段：
`name / source / sourceRevision / sourceModelSha256 / conversion{tool,version,opset} /
onnxSha256 / license / licenseFile / usage`（usage 是一句话用途说明）。

三条钉子：
① **哈希要真算**：旁证写的 `onnxSha256` 不等于盘上这份，就是换过档，必须进 problems；
② **许可不许猜**：读不到 LICENSE 原文就写 `UNVERIFIED`（证件照那条线上
   RVM 的「只有 GPL-3.0、权重无单独授权」最后是下架不发）；
③ **只上报不炸**：缺文件、JSON 坏了都只是一条 problems，状态端点照常应答（§4.3）。
"""

import json

import pytest

from kernel.api import handlers
from kernel.api.staging import Staging
from kernel.shared import paths, provenance

ALL_FIELDS = list(provenance.REQUIRED_FIELDS)


def entry(name: str, digest: str, license_: str = "Apache-2.0") -> dict:
    return {"name": name,
            "source": "https://example.invalid/" + name,
            "sourceRevision": "deadbeef" * 8,
            "sourceModelSha256": None,
            "conversion": {"tool": "torch.onnx.export", "version": "pytorch 2.0", "opset": 17},
            "onnxSha256": digest, "license": license_, "licenseFile": "LICENSE",
            "usage": "测试用假权重（临时目录，不落仓库）"}


@pytest.fixture
def models(tmp_path, monkeypatch):
    """把权重目录指到临时目录：旁证检查读的是**盘上的模块目录**，
    用真目录测会把「改台账」变成「改仓库里的权重说明」，那是主线的事。"""
    root = tmp_path / "models"
    for m in paths.MODULES:
        (root / m).mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(paths, "models_dir", lambda module=None: root / (module or ""))

    def put(name: str, module: str = "imagefix", body: bytes = b"fake-onnx-bytes") -> dict:
        f = root / module / name
        f.write_bytes(body)
        return {"file": f, "sha": provenance.sha256_file(f)}
    return put


# ── 本仓真实台账 ────────────────────────────────────────────────────────────
def test_every_shipped_weight_has_a_matching_sidecar():
    """盘上每份权重的旁证都在、八个字段齐、`onnxSha256` 等于文件本体。"""
    rows = provenance.check()
    names = {f"{r['module']}/{r['weight']}" for r in rows["checked"]}
    assert {"idphoto/modnet.onnx", "idphoto/face_detection_yunet_2023mar.onnx",
            "imagefix/uvdoc_best_model.onnx", "imagefix/uvdoc_best_model.pkl",
            "imagefix/docquadnet256.ort"} <= names or names == set()
    # RetinaFace 已从打包清单移除（授权链两跳都断），开发机上那份文件不再要求有旁证存在：
    # 它在 pack/assemble.py 的 BANNED 里，拼包时会被清掉。
    # DocAligner 那三枚找边 ONNX 因许可未闭环出局（§6 C-4，2026-10-17），**不许再回到仓里**；
    # 2026-11-06 起 imagefix 发的是 UVDoc（MIT）与 DocQuadNet（Apache-2.0），不在此列。
    assert not [n for n in names if any(b in n for b in
                                       ("fastvit", "lcnet050", "lcnet100"))], names
    assert rows["problems"] == [], rows["problems"]
    assert rows["ok"] is True
    for r in rows["checked"]:
        assert r["has_sidecar"] is True and r["hash_matches"] is True
        assert r["onnx_sha256"] and len(r["onnx_sha256"]) == 64


def test_licenses_are_only_verified_values_or_the_explicit_unknown():
    """`license` 只许是「读过原文核实过的标识」或**原样一个 UNVERIFIED**，
    不许出现「看着像 MIT」的猜测（README 徽章与 model card 的 license: 标签都不算依据）。"""
    allowed = {"Apache-2.0", "MIT", "BSD-3-Clause", "Unlicense", "CC0-1.0", "GPL-3.0",
               "AGPL-3.0", provenance.LICENSE_UNVERIFIED}
    for r in provenance.check()["checked"]:
        assert r["license"] in allowed, (r["weight"], r["license"])
    un = provenance.check()["unverified_license"]
    assert set(un) <= {f"{r['module']}/{r['weight']}" for r in provenance.check()["checked"]}


def test_sidecar_files_json_are_valid_and_field_complete():
    for f in paths.models_dir("imagefix").glob("*" + provenance.SIDECAR_SUFFIX):
        data = json.loads(f.read_text("utf-8"))
        assert sorted(data) == sorted(ALL_FIELDS), f"{f.name} 字段必须正好是这八个"
        assert sorted(data["conversion"]) == sorted(provenance.REQUIRED_CONVERSION)


# ── 缺旁证 / 哈希不符 / JSON 坏了 ───────────────────────────────────────────
def test_missing_sidecar_is_a_problem_that_names_the_place(models):
    models("a_model.onnx")
    rows = provenance.check("imagefix")
    assert rows["ok"] is False
    assert any("缺溯源旁证" in p and "a_model.onnx" in p and
               "a_model.onnx.provenance.json" in p for p in rows["problems"]), rows["problems"]
    assert rows["no_sidecar"] == ["imagefix/a_model.onnx"]


def test_hash_mismatch_is_reported_with_both_prefixes(models):
    got = models("a_model.onnx")
    provenance.write_sidecar(got["file"], entry("a", "0" * 64))
    rows = provenance.check("imagefix")
    assert rows["ok"] is False
    hit = [p for p in rows["problems"] if "不一致" in p]
    assert len(hit) == 1 and got["sha"][:16] in hit[0] and "0000000000000000" in hit[0]
    assert "重新按旁证里的 source/sourceRevision 取档" in rows["fix_if_mismatch"]


def test_matching_sidecar_clears_the_problem(models):
    got = models("a_model.onnx")
    provenance.write_sidecar(got["file"], entry("a", got["sha"]))
    rows = provenance.check("imagefix")
    assert rows["ok"] is True and rows["problems"] == []
    assert rows["checked"][0]["hash_matches"] is True


def test_ragged_sidecar_fields_are_named(models):
    got = models("a_model.onnx")
    bad = entry("a", got["sha"])
    del bad["sourceRevision"]
    del bad["conversion"]["opset"]
    provenance.sidecar_path(got["file"]).write_text(json.dumps(bad), "utf-8")
    rows = provenance.check("imagefix")
    problem = " ".join(rows["problems"])
    assert "sourceRevision" in problem and "conversion.opset" in problem


def test_unreadable_sidecar_is_a_problem_not_an_exception(models):
    got = models("a_model.onnx")
    provenance.sidecar_path(got["file"]).write_text("{这不是 JSON", "utf-8")
    rows = provenance.check("imagefix")
    assert rows["ok"] is False and any("读不出来" in p for p in rows["problems"])


def test_unverified_license_is_listed_separately_not_blocked(models):
    """许可没核实要**单列一栏**给主线追，而不是混进 problems：
    旁证齐、哈希对，但许可是法务问题不是装机问题（§8 许可纪律）。"""
    got = models("a_model.onnx")
    provenance.write_sidecar(got["file"], entry("a", got["sha"], license_="UNVERIFIED"))
    rows = provenance.check("imagefix")
    assert rows["ok"] is True and rows["problems"] == []
    assert rows["unverified_license"] == ["imagefix/a_model.onnx"]


def test_write_sidecar_refuses_an_incomplete_entry(models):
    got = models("a_model.onnx")
    half = entry("a", got["sha"])
    del half["licenseFile"]
    with pytest.raises(ValueError) as ex:
        provenance.write_sidecar(got["file"], half)
    assert "licenseFile" in str(ex.value)


def test_empty_onnxsha256_cannot_self_certify(models):
    """旁证不写哈希 = 无法核对「盘上这份是不是旁证说的那一版」，必须响。"""
    got = models("a_model.onnx")
    e = entry("a", "")
    provenance.write_sidecar(got["file"], e)
    rows = provenance.check("imagefix")
    assert rows["ok"] is False and any("没写 onnxSha256" in p for p in rows["problems"])


def test_hash_cache_follows_the_file_not_the_path(models):
    """换档（内容变了）之后不许拿旧哈希自证 —— 缓存键含大小/mtime，
    这条是防「同一文件名被覆盖后台账还说一致」。"""
    got = models("a_model.onnx")
    first = provenance.sha256_file(got["file"])
    got["file"].write_bytes(b"a-completely-different-weight-file")
    second = provenance.sha256_file(got["file"])
    assert first != second


# ── 进 /api/status 的 problems（与陈旧字节码那条同机制）──────────────────────
def test_status_puts_a_missing_sidecar_into_problems(models, tmp_path):
    models("needs_a_sidecar.onnx")
    report = handlers.status_report(staging=Staging(tmp_path))
    assert any("缺溯源旁证" in p and "needs_a_sidecar.onnx" in p for p in report["problems"])
    assert report["ok"] is False
    assert report["weight_provenance"]["ok"] is False
    # 但其它部分照常应答：状态端点不许因为一项挂了整份丢（§4.3）
    assert report["capabilities"] and report["inference"]["plan"]["backend"]
    assert report["kernel"]["process"] == "anttoolbox-kernel"


def test_status_problems_carry_a_hash_mismatch(models, tmp_path):
    got = models("swapped.onnx")
    provenance.write_sidecar(got["file"], entry("s", "f" * 64))
    report = handlers.status_report(staging=Staging(tmp_path))
    assert any("权重与溯源旁证不一致" in p for p in report["problems"])


def test_status_reports_the_real_ledger_clean(tmp_path):
    """这台机器上（权重在位）整份台账应当是干净的 —— 报告里的旁证栏与
    `weight_dirs` 栏必须说同一件事：盘上有几份、每份配没配。"""
    report = handlers.status_report(staging=Staging(tmp_path))
    on_disk = report["weight_dirs"]["imagefix"]["files"]
    rows = report["weight_provenance"]["checked"]
    if on_disk:
        assert {r["weight"] for r in rows if r["module"] == "imagefix"} >= {
            f["name"] for f in on_disk}
    assert report["weight_provenance"]["problems"] == [] or not rows


def test_problems_survive_a_broken_provenance_layer(tmp_path, monkeypatch):
    """检查本身挂了（目录权限、JSON 库缺席）也要变成一条 problems，
    而不是把 `/api/status` 变成 500 —— 宿主探针只剩「连不上」就等于什么都没报。"""
    monkeypatch.setattr(provenance, "check",
                        lambda module=None: (_ for _ in ()).throw(RuntimeError("盘读不动")))
    report = handlers.status_report(staging=Staging(tmp_path))
    assert any("盘读不动" in p for p in report["problems"])
    assert report["capabilities"] and report["weights"]
