package api

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
)

// Root 返回 WeMind 根目录，与 Node 侧 WEMIND_HOME 一致。
func Root() (string, error) {
	if root := os.Getenv("WEMIND_HOME"); root != "" {
		return root, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("找不到用户目录: %w", err)
	}
	return filepath.Join(home, ".wemind"), nil
}

type registry struct {
	Default  string                 `json:"default"`
	Accounts map[string]accountMeta `json:"accounts"`
}

type accountMeta struct {
	Key     string `json:"key"`
	Label   string `json:"label"`
	AddedAt int64  `json:"addedAt"`
}

// Discover 读 accounts.json 和每个账号的 ui.json。单个账号缺运行态只标记为
// 离线，不让整个列表失败。
func Discover(root string) ([]Account, error) {
	raw, err := os.ReadFile(filepath.Join(root, "accounts.json"))
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("读取 accounts.json 失败: %w", err)
	}
	var reg registry
	if err := json.Unmarshal(raw, &reg); err != nil {
		return nil, fmt.Errorf("accounts.json 格式不对: %w", err)
	}
	metas := make([]accountMeta, 0, len(reg.Accounts))
	for _, meta := range reg.Accounts {
		if meta.Key == "" {
			continue
		}
		if meta.Label == "" {
			meta.Label = meta.Key
		}
		metas = append(metas, meta)
	}
	sort.Slice(metas, func(i, j int) bool {
		if metas[i].Key == reg.Default {
			return true
		}
		if metas[j].Key == reg.Default {
			return false
		}
		if metas[i].AddedAt != metas[j].AddedAt {
			return metas[i].AddedAt < metas[j].AddedAt
		}
		return metas[i].Key < metas[j].Key
	})

	accounts := make([]Account, 0, len(metas))
	for _, meta := range metas {
		acc := Account{Key: meta.Key, Label: meta.Label}
		rtRaw, err := os.ReadFile(filepath.Join(root, meta.Key, "ui.json"))
		if err != nil {
			if os.IsNotExist(err) {
				acc.DiscoveryErr = "没有 ui.json，daemon 可能没启动"
			} else {
				acc.DiscoveryErr = fmt.Sprintf("读 ui.json 失败: %v", err)
			}
			accounts = append(accounts, acc)
			continue
		}
		var rt Runtime
		if err := json.Unmarshal(rtRaw, &rt); err != nil {
			acc.DiscoveryErr = "ui.json 格式不对"
			accounts = append(accounts, acc)
			continue
		}
		if rt.Port <= 0 || rt.Token == "" {
			acc.DiscoveryErr = "ui.json 里没有有效 port/token"
			accounts = append(accounts, acc)
			continue
		}
		acc.Runtime = rt
		acc.HasRuntime = true
		accounts = append(accounts, acc)
	}
	return accounts, nil
}
