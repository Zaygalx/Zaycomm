# Official testnet attempt, closeout session

Date: 2026-11-02, 13:30-13:37 UTC. Host: this VPS. Binary: Beldex v7.0.4.

## What was different this time

Earlier attempts pointed the daemon at mainnet seed hostnames and guessed at
putative testnet names. The v7.0.4 binary itself carries the testnet seeds as
strings:

    seed1.rpcnode.stream:19090   (mainnet)
    seed2.rpcnode.stream:19090
    seed3.rpcnode.stream:19090
    seed4.rpcnode.stream:19090
    seed5.rpcnode.stream:19090
    test1.rpcnode.stream:29090   (testnet)
    test2.rpcnode.stream:29090

So the correct testnet peers are test1 and test2 on port 29090, not the mainnet
port 19090 probed before.

## Reachability

    test1.rpcnode.stream -> 194.5.152.31
    test2.rpcnode.stream -> 209.126.86.103

TCP 29090 on both: **connection refused**. Ports open on those hosts: 443 on
194.5.152.31 and 8080 on 209.126.86.103, both answering nginx. Neither speaks
the daemon RPC:

    POST https://194.5.152.31/json_rpc      502 Bad Gateway (nginx/1.18.0)
    POST http://209.126.86.103:8080/json_rpc   404 Not Found (nginx/1.18.0)

## Daemon pointed at its own embedded testnet seeds

    beldexd --testnet --data-dir /root/beldex-test/chain-testnet-closeout \
      --rpc-bind-port 28091 --p2p-bind-port 29090 \
      --seed-node test1.rpcnode.stream:29090 \
      --seed-node test2.rpcnode.stream:29090 \
      --non-interactive --log-file /root/beldex-test/testnet-closeout.log

Result after 150 s:

    get_info: height 1, outgoing_connections_count 0, incoming 0, testnet true
    log:  WARNING src/p2p/net_node.inl:1746  No incoming connections - check
          firewalls/routers allow port 29090

The only peer-related line in the whole log is that warning: no connection to
either seed was made, because both refuse TCP.

## Conclusion

The official Beldex testnet cannot be joined from this host, and the failure is
not a local firewall or a wrong port: the seeds the released binary trusts
answer nothing on their own testnet port. Without peers there is no chain, no
faucet-creditable balance, and no settlement. Stage 7-8 remain blocked on
external infrastructure, which is exactly what milestone M1 in
`GRANT_RESPONSE.md` is scoped to buy.

Local disk at the time of the attempt: 1.7 GB free of 39 GB, which is also below
the ~30 GB a full testnet chain needs, so even a reachable seed would not make
this host viable without added storage.
