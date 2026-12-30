package controller

import (
	"encoding/json"
	"fmt"
	"io"
	"log/slog"

	"github.com/gin-gonic/gin"
	"github.com/w7panel/w7panel-sitemanager/app/application/logic"
	"github.com/w7panel/w7panel-sitemanager/common/dao"
	"github.com/w7panel/w7panel-sitemanager/common/helper"
	abstractController "github.com/we7coreteam/w7-rangine-go/v2/src/http/controller"
	admissionv1 "k8s.io/api/admission/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
)

const groupAPI = "w7panel.com"

type appGroupObject struct {
	metav1.TypeMeta `json:",inline"`
	Metadata        metav1.ObjectMeta `json:"metadata"`
}

type AppGroup struct {
	RemoveSiteRootDir bool
	abstractController.Abstract
}

func (c AppGroup) Delete(ctx *gin.Context) {
	body, err := io.ReadAll(ctx.Request.Body)
	if err != nil {
		writeAdmissionError(ctx, "", fmt.Errorf("read admission review: %w", err))
		return
	}

	review := admissionv1.AdmissionReview{}
	if err := json.Unmarshal(body, &review); err != nil {
		writeAdmissionError(ctx, "", fmt.Errorf("decode admission review: %w", err))
		return
	}
	if review.Request == nil {
		writeAdmissionError(ctx, "", fmt.Errorf("empty admission request"))
		return
	}

	response := &admissionv1.AdmissionResponse{
		UID:     review.Request.UID,
		Allowed: true,
	}
	if isGroupDelete(review.Request) {
		req := *review.Request
		go func() {
			if err := c.handleDelete(&req); err != nil {
				slog.Error("handle appgroup delete webhook error", "err", err)
			}
		}()
	}

	ctx.JSON(200, admissionv1.AdmissionReview{
		TypeMeta: metav1.TypeMeta{
			APIVersion: admissionv1.SchemeGroupVersion.String(),
			Kind:       "AdmissionReview",
		},
		Response: response,
	})
}

func isGroupDelete(req *admissionv1.AdmissionRequest) bool {
	return req != nil && req.Operation == admissionv1.Delete && (req.DryRun == nil || !*req.DryRun) &&
		req.Namespace == "" && req.SubResource == "" && req.Resource == (metav1.GroupVersionResource{Group: groupAPI, Version: "v1alpha1", Resource: "appgroups"})
}

func deletedGroup(req *admissionv1.AdmissionRequest, namespace string) (string, error) {
	if !isGroupDelete(req) {
		return "", nil
	}
	group, err := decodeAppGroup(req.OldObject)
	if err != nil {
		return "", err
	}
	meta := group.Metadata
	if group.APIVersion != groupAPI+"/v1alpha1" || group.Kind != "AppGroup" || meta.Namespace != "" || meta.Name == "" || meta.Name != req.Name || meta.UID == "" {
		return "", fmt.Errorf("invalid AppGroup delete identity")
	}
	if namespace == "" || meta.Labels["w7panel.com/namespace"] != namespace {
		return "", nil
	}
	return meta.Name, nil
}

func (c AppGroup) handleDelete(req *admissionv1.AdmissionRequest) error {
	namespace := helper.SiteNamespace()
	name, err := deletedGroup(req, namespace)
	if err != nil || name == "" {
		return err
	}
	count, err := deleteSitesByAppGroup(name, c.RemoveSiteRootDir)
	if err != nil {
		return err
	}
	slog.Info("handled appgroup delete", "namespace", namespace, "name", name, "sites", count)
	return nil
}

func decodeAppGroup(raw runtime.RawExtension) (appGroupObject, error) {
	group := appGroupObject{}
	if len(raw.Raw) == 0 {
		return group, fmt.Errorf("appgroup delete admission oldObject is empty")
	}
	if err := json.Unmarshal(raw.Raw, &group); err != nil {
		return group, fmt.Errorf("decode appgroup oldObject: %w", err)
	}
	return group, nil
}

func deleteSitesByAppGroup(appGroupName string, removeDirectory bool) (int, error) {
	sites, err := dao.Q.Site.Find()
	if err != nil {
		return 0, err
	}

	deletedCount := 0
	for _, site := range sites {
		if site.Ext.K8sAppName != appGroupName {
			continue
		}
		if err := (logic.Site{}).DeleteSite(*site, removeDirectory); err != nil {
			return deletedCount, err
		}
		deletedCount++
	}

	return deletedCount, nil
}

func writeAdmissionError(ctx *gin.Context, uid string, err error) {
	ctx.JSON(200, admissionv1.AdmissionReview{
		TypeMeta: metav1.TypeMeta{
			APIVersion: admissionv1.SchemeGroupVersion.String(),
			Kind:       "AdmissionReview",
		},
		Response: &admissionv1.AdmissionResponse{
			UID:     types.UID(uid),
			Allowed: true,
			Warnings: []string{
				err.Error(),
			},
		},
	})
}
