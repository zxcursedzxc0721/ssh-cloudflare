// Package protocol — кадры протокола между Go-клиентами (server/client)
// и релеем (Cloudflare Worker, relay/src/tunnel.ts).
//
// Текстовые кадры = JSON (служебные), бинарные кадры = данные SSH.
package protocol

import "encoding/json"

// Version — версия протокола (поле v во всех служебных кадрах).
const Version = 2

// Коды закрытия WebSocket (диапазон 4000–4999 зарезервирован под приложение).
const (
	CloseProtocolError = 4400
	// CloseBadKey — ключ не подходит к tunnel_id или отсутствует.
	CloseBadKey    = 4401
	CloseNotPaired = 4402
	ClosePeerGone  = 4403
	CloseReplaced  = 4410
)

// CloseNormal — штатное закрытие сессии.
const CloseNormal = 1000

// Role — роль подключающегося к релею.
type Role string

const (
	// RoleServer — домашний ПК: принимает yamux-потоки и ходит в sshd.
	RoleServer Role = "server"
	// RoleClient — машина подключения: слушает локальный TCP и открывает потоки.
	RoleClient Role = "client"
)

// Hello — первый текстовый кадр после открытия WebSocket.
//
//	{"v":2,"role":"server","key":"<64 hex>"}
//	{"v":2,"role":"client","key":"<64 hex>"}
type Hello struct {
	V    int    `json:"v"`
	Role Role   `json:"role"`
	Key  string `json:"key"`
}

// Control — служебные кадры от релея (и наши ping-запросы).
//
//	{"v":2,"ok":true}                        — hello принят
//	{"v":2,"ok":false,"error":"bad key"}     — hello отклонён
//	{"v":2,"event":"paired"}                 — оба конца в туннеле, сессия готова
//	{"v":2,"event":"peer_closed"}            — противоположный конец отключился
//	{"v":2,"pong":true}                      — ответ на {"v":2,"ping":true}
type Control struct {
	V     int    `json:"v"`
	OK    *bool  `json:"ok,omitempty"`
	Error string `json:"error,omitempty"`
	Event string `json:"event,omitempty"`
	Ping  bool   `json:"ping,omitempty"`
	Pong  bool   `json:"pong,omitempty"`
}

// ParseControl разбирает текстовый служебный кадр.
func ParseControl(data []byte) (Control, error) {
	var c Control
	err := json.Unmarshal(data, &c)
	return c, err
}

// IsEvent сообщает, является ли кадр событием с данным именем.
func (c Control) IsEvent(name string) bool {
	return c.Event == name
}
