"""Build one Worker secret update from a dedicated Linux SDK pairing."""

import json
import logging
import os
import re
import stat
import sys
import uuid

from musegadget import config, muse_api, server_hosts


def gadget(saved, sdk_token):
    """Resolve the phone's selected VM once. Never upload access or VM tokens."""
    if (
        not sdk_token
        or config.pairing_problem(saved)
        or config.custom_server_hosts()
        or saved.get("token_type") != "device"
        or saved.get("sdk_token_hint") != config.sdk_token_hint(sdk_token)
        or not re.fullmatch("gadget-[0-9a-f]{6}", saved["node_id"])
        or not re.fullmatch(r"(?:hatch_refresh:)?[!-9;-~]+", saved["refresh_token"])
        or len(saved["refresh_token"]) > 4096
        or saved.get("api_url_v2") not in (None, "", muse_api.api_root())
        or not server_hosts.noise_allowed(saved.get("noise_host"))
    ):
        raise ValueError("Invalid pairing")
    leases, status = muse_api.fetch_vms_with_status(saved["access_token"])
    selected = saved.get("preferred_vm_id")
    if selected:
        leases = [vm for vm in leases if muse_api.vm_session_id(vm) == selected]
    elif len(leases) > 1:
        leases = [vm for vm in leases if vm.get("is_default") is True]
    if status != 200 or len(leases) != 1:
        raise ValueError("No unique lease")
    vm_id = muse_api.vm_session_id(leases[0])
    if not re.fullmatch("[A-Za-z0-9-]{1,64}", vm_id):
        raise ValueError("Invalid VM")
    return {
        "nodeId": saved["node_id"],
        "vmId": vm_id,
        "sessionId": str(uuid.uuid4()),
        "sdkToken": sdk_token,
        "refreshToken": saved["refresh_token"],
    }


def main():
    if not stat.S_ISFIFO(os.fstat(sys.stdout.fileno()).st_mode):
        sys.exit("Pipe the output as docs/muse.md shows. It holds credentials.")
    logging.disable(logging.CRITICAL)
    try:
        saved = config.load_json(config.PAIRING_FILE)
        value = gadget(saved, config.sdk_token())
        update = {"name": "TARGET_MUSE", "type": "secret_text", "text": json.dumps(value)}
        sys.stdout.write(json.dumps(update))
        sys.stdout.flush()
    except Exception:
        sys.exit("No usable dedicated pairing or lease. Check the device and SDK configuration.")


if __name__ == "__main__":
    main()
