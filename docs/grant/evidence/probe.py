import json, urllib.request, sys

def call(method, params=None):
    req = urllib.request.Request('http://127.0.0.1:29083/json_rpc',
        data=json.dumps({'jsonrpc':'2.0','id':method,'method':method,'params':params or {}}).encode(),
        headers={'content-type':'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())
    except Exception as e:
        return None, {'transport': str(e)}

address = call('get_address')[1]['result']['address']
out = {'get_address': address}
out['get_balance'] = call('get_balance', {'account_index':0})[1]
out['get_height'] = call('get_height')[1]
out['describe_transfer_bogus'] = call('describe_transfer', {'unsigned_txset':'deadbeef'})[1]
out['sign_transfer_bogus'] = call('sign_transfer', {'unsigned_txset':'deadbeef'})[1]
out['sign_transfer_bogus_exportraw'] = call('sign_transfer', {'unsigned_txset':'deadbeef','export_raw':True})[1]
out['submit_transfer_bogus'] = call('submit_transfer', {'tx_data_hex':'deadbeef'})[1]
out['get_transfer_by_txid_unknown'] = call('get_transfer_by_txid', {'txid':'f'*64})[1]
out['transfer_self_no_funds'] = call('transfer', {'destinations':[{'address':address,'amount':1}], 'account_index':0, 'do_not_relay':True, 'priority':0, 'get_tx_key':True})[1]
out['unknown_method'] = call('no_such_method')[1]
out['address_len'] = len(address)
json.dump(out, open('02-wallet-methods.json','w'), indent=2)
for k,v in out.items():
    s = json.dumps(v)
    print(k, '->', s[:300])
