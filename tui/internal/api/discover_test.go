package api

import (
	"os"
	"path/filepath"
	"testing"
)

func writeFile(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestDiscoverReadsRegistryAndRuntime(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "accounts.json"), `{
		"default": "b",
		"accounts": {
			"a": {"key":"a","label":"Alpha","addedAt":1},
			"b": {"key":"b","label":"Beta","addedAt":2}
		}
	}`)
	writeFile(t, filepath.Join(root, "a", "ui.json"), `{"version":1,"pid":1,"port":4311,"token":"ta"}`)
	writeFile(t, filepath.Join(root, "b", "ui.json"), `{"version":1,"pid":2,"port":4312,"token":"tb"}`)
	accounts, err := Discover(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(accounts) != 2 {
		t.Fatalf("accounts = %d", len(accounts))
	}
	if accounts[0].Key != "b" || !accounts[0].HasRuntime {
		t.Fatalf("default should be first with runtime: %+v", accounts[0])
	}
	if accounts[1].Key != "a" || accounts[1].Runtime.Port != 4311 {
		t.Fatalf("second account wrong: %+v", accounts[1])
	}
}

func TestDiscoverOfflineAccount(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "accounts.json"), `{"accounts":{"a":{"key":"a","label":"A","addedAt":1}}}`)
	accounts, err := Discover(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(accounts) != 1 || accounts[0].HasRuntime || accounts[0].DiscoveryErr == "" {
		t.Fatalf("expected offline account: %+v", accounts)
	}
}

func TestDiscoverBadRegistry(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "accounts.json"), `{`)
	if _, err := Discover(root); err == nil {
		t.Fatal("expected error")
	}
}

func TestDiscoverMissingRegistry(t *testing.T) {
	accounts, err := Discover(t.TempDir())
	if err != nil || len(accounts) != 0 {
		t.Fatalf("missing registry should be empty: %v %+v", err, accounts)
	}
}
