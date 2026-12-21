"""Offline checks for the one-time SDK provisioning helper."""

import unittest
import uuid
from unittest.mock import patch

from musegadget import config
from tools.muse_secret import gadget


class SecretTest(unittest.TestCase):
    token = "mgst_" + "A" * 43
    saved = {
        "node_id": "gadget-abcdef",
        "token_type": "device",
        "access_token": "synthetic-access",
        "refresh_token": "hatch_refresh:synthetic",
        "sdk_token_hint": config.sdk_token_hint(token),
        "preferred_vm_id": "preferred",
    }
    leases = [
        {"vm_id": "other", "is_default": True, "vm_auth_token": "synthetic-vm"},
        {"vm_id": "preferred"},
    ]

    @patch("tools.muse_secret.muse_api.fetch_vms_with_status")
    def test_pins_and_minimizes(self, fetch):
        fetch.return_value = self.leases, 200
        result = gadget(self.saved, self.token)
        fetch.assert_called_once_with(self.saved["access_token"])
        self.assertEqual(uuid.UUID(result.pop("sessionId")).version, 4)
        self.assertEqual(result, {
            "nodeId": "gadget-abcdef", "sdkToken": self.token,
            "vmId": "preferred", "refreshToken": self.saved["refresh_token"],
        })
        saved = dict(self.saved, preferred_vm_id="")
        self.assertEqual(gadget(saved, self.token)["vmId"], "other")

    @patch("tools.muse_secret.muse_api.fetch_vms_with_status")
    def test_refuses_an_unexpected_pairing(self, fetch):
        for key, value in [
            ("sdk_token_hint", "different"), ("api_url_v2", "https://other.invalid"),
            ("noise_host", "other.invalid"), ("node_id", "bad"), ("refresh_token", "a:b"),
        ]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                gadget({**self.saved, key: value}, self.token)
        fetch.assert_not_called()

    @patch("tools.muse_secret.muse_api.fetch_vms_with_status")
    def test_no_fallback_on_a_lost_lease(self, fetch):
        for answer in [([], None), (self.leases, 401), (self.leases[:1], 200)]:
            fetch.return_value = answer
            with self.assertRaises(ValueError):
                gadget(self.saved, self.token)
