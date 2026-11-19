package main

import (
	"bytes"
	"fmt"
	"testing"
	"time"

	"github.com/google/nftables"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

func TestNativeBindingShortNameAndLifecycle(t *testing.T) {
	gs, err := nativeBindingGroups("pt-x", []tapBindingAdd{{l2iso.SetTapIP, "10.42.1.2"}})
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gs[0].elems[0].Key[4:16], make([]byte, 12)) {
		t.Fatal("nonzero interface padding")
	}
	table := &nftables.Table{Name: l2iso.BridgeTable, Family: nftables.TableFamilyBridge}
	good := nftables.Set{Table: table, Name: gs[0].name, KeyType: gs[0].typ}
	for _, change := range []func(*nftables.Set){
		func(s *nftables.Set) { s.KeyType.Bytes++ },
		func(s *nftables.Set) { s.Table = &nftables.Table{Name: "wrong", Family: table.Family} },
		func(s *nftables.Set) { s.Table = &nftables.Table{Name: table.Name, Family: nftables.TableFamilyINet} },
		func(s *nftables.Set) { s.Timeout = time.Second },
	} {
		bad := good
		change(&bad)
		if bindingSchemaOK(&bad, table, gs[0]) {
			t.Fatal("invalid schema accepted")
		}
	}
	r := newRecorder()
	r.install(t)
	tryNativeTapBindings = func(tap string, adds []tapBindingAdd) error {
		if _, ok := managedTaps[tap]; !ok {
			return fmt.Errorf("no managed declaration")
		}
		return nil
	}
	stageTapBindings("pt-x", l2iso.Binding{IP: "10.42.1.2"})
	if len(r.scripts) != 0 {
		t.Fatal("native stage failed managed declaration")
	}
	if _, ok := managedTaps["pt-x"]; !ok {
		t.Fatal("declaration lost")
	}
}
