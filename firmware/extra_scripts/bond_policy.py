"""Keep NimBLE 2.3.6 from deleting a saved bond on a remote re-pair request."""
from pathlib import Path

Import("env")
# Run during library compilation, after dependency installation. Only the build
# copy changes; a different upstream implementation must be reviewed explicitly.
def keep_bond(build_env, node):
    src = Path(node.srcnode().get_abspath())
    text = src.read_text(encoding="utf-8")
    start = text.index("        case BLE_GAP_EVENT_REPEAT_PAIRING:")
    end = text.index("        case BLE_GAP_EVENT_ENC_CHANGE:", start)
    if "ble_store_util_delete_peer(" not in text[start:end]:
        raise RuntimeError("Review updated NimBLE repeat-pairing policy")
    output = Path(build_env.subst("$BUILD_DIR")) / "NimBLEServer-owner.cpp"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(text[:start] + "        case BLE_GAP_EVENT_REPEAT_PAIRING:\n"
                      "            return BLE_GAP_REPEAT_PAIRING_IGNORE;\n" + text[end:], encoding="utf-8")
    return build_env.Object(target=str(output.with_suffix(".o")), source=str(output),
                            CPPPATH=[str(src.parent)] + list(build_env.get("CPPPATH", [])))[0]

env.AddBuildMiddleware(keep_bond, "*/NimBLEServer.cpp")
