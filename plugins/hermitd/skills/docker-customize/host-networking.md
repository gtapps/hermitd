# Host networking after a restart

On Linux, a firewall rule can match the incoming bridge interface as well as the resident's source address, destination and port. `hermitd restart` runs `docker compose down` before bringing the stack back up. Compose removes managed networks, including the default network. The replacement can have the same Compose name and source address but a different network ID and host bridge name. Stop/start and updates that recreate the stack can do the same.

Resident health checks the session. Test the host service separately. These examples apply to Linux bridge networks. Skip them for `network_mode: host`.

## Trace the connection

Before restarting, resolve the service name from the resident and record the destination IP the client actually uses. Test the service from the resident and record the expected response. An authentication challenge can confirm reachability, but also check the normal authenticated operation.

On the Docker host, set `OWNER` to the running container ID for `hermit`, or for `hermit-netguard` when LAN containment is on. Set `DEST` to the destination IP. With permission to inspect the network namespace, run:

```bash
pid=$(docker inspect -f '{{.State.Pid}}' "$OWNER")
sudo nsenter --target "$pid" --net ip route get "$DEST"
docker inspect -f '{{range $name, $net := .NetworkSettings.Networks}}{{println $name $net.IPAddress $net.NetworkID}}{{end}}' "$OWNER"
```

Match the route's `src` to the attached IPv4 address. For IPv6, inspect `GlobalIPv6Address` instead. Set `NETWORK` to the matching network name and check the host interface:

```bash
docker network inspect -f '{{.Id}} {{index .Options "com.docker.network.bridge.name"}}' "$NETWORK"
ip -brief link show type bridge
```

For a user-defined bridge without an explicit interface name, look for `br-` followed by the first 12 characters of the network ID. Confirm it exists on the host. The route's `dev` is inside the container.

With multiple networks, repeat for each destination. Attachment order alone cannot identify the route. Compose leaves external networks in place on teardown. If an external network already carries this traffic, check its bridge and the source address after reattachment before changing anything.

## Pin the bridge only when needed

**Validated with `docker compose config` only.** Live verification across two restarts is outstanding. Use the example that matches your network. Choose a unique bridge name per network on the host (at most 15 characters). Check `ip link`, `ip route show table all` and the subnets of existing Docker networks for conflicts, including VPN routes and other residents. Avoid the gateway, reserved addresses and other endpoints.

Save the existing `docker-compose.override.yml` or record that it was absent. Merge the relevant keys into that file, keeping existing settings. Leave generated files untouched.

### Ordinary default bridge

Use this only when the managed default network carries the traffic. Pin both the host bridge name and the resident's IPv4 address on the default network. Replace the example subnet and address with an unused private range and address. If the network already has IPAM settings, use a free address in its existing subnet and omit the example IPAM block.

```yaml
services:
  hermit:
    networks:
      default:
        ipv4_address: 192.0.2.10
networks:
  default:
    driver: bridge
    driver_opts:
      com.docker.network.bridge.name: br-probe
    ipam:
      config:
        - subnet: 192.0.2.0/24
```

### LAN containment

Keep the [security overlay](../../docs/docker-security.md) subnet, gateway and static Netguard address. Set only the bridge name on its existing network:

```yaml
networks:
  hermit-net:
    driver_opts:
      com.docker.network.bridge.name: br-probe
```

Keep `hermit` on `network_mode: service:hermit-netguard` with its `service_healthy` dependency. Adding `networks` to `hermit` conflicts with namespace sharing. Leave DNS and egress policy intact.

## Verify and roll back

1. [Validate the merged stack](SKILL.md#volumes-ports-and-env) in base, security overlay, operator override order. Review the diff and approve the intended changes on the host. Keep host access limited to the intended interface, source, destination, protocol and port. If the bridge name or source address changes, have the host administrator replace the old match with the new values without widening access.
2. Run `hermitd restart` twice, completing the checks after each restart. Refresh container IDs, resolve the destination again and repeat the route and service checks. Record the network ID, bridge name and source each time. The ID can change. The intended bridge and source should stay fixed. With containment, verify Netguard becomes healthy before `hermit` starts and previously blocked traffic remains blocked.
3. If checks fail, stop before the next restart. Restore the saved override. If you created it for this change, delete it only if it still contains just this change. Preserve any later edits. Validate, review and approve the restored stack. Run `hermitd restart` if running or `hermitd start` if stopped. Recheck the actual route and service. Have the administrator reconcile any stale rules with the restored configuration, since rollback can create another bridge.
